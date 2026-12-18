import React, { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  ArrowLeftRight,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FileSpreadsheet,
  FolderOpen,
  GitCompare,
  Play,
  Search,
} from "lucide-react";
import { SearchableSelect } from "../components/SearchableSelect";
import {
  CsvDiffPayload,
  FolderCsvDiffEntry,
  FolderCsvEntry,
  FolderDiffPayload,
} from "../types";

interface CsvCompareProps {
  folderPath: string | null;
  folderCsvs: FolderCsvEntry[];
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function shortPathTail(p: string, segments = 2): string {
  const parts = p.split(/[/\\]+/).filter(Boolean);
  if (parts.length <= segments) return p;
  return parts.slice(-segments).join("/");
}

export const CsvCompare: React.FC<CsvCompareProps> = ({
  folderPath,
  folderCsvs,
}) => {
  const [compareMode, setCompareMode] = useState<"files" | "folders">("files");
  const [setupExpanded, setSetupExpanded] = useState<boolean>(true);

  // 2-File Diff state
  const [leftPath, setLeftPath] = useState<string>("");
  const [rightPath, setRightPath] = useState<string>("");
  const [leftHeaders, setLeftHeaders] = useState<string[]>([]);
  const [rightHeaders, setRightHeaders] = useState<string[]>([]);
  const [keyColumns, setKeyColumns] = useState<string[]>([]);
  const [keySearch, setKeySearch] = useState<string>("");
  const [trimAndCi, setTrimAndCi] = useState<boolean>(true);
  const [maxDiffRows, setMaxDiffRows] = useState<number>(1000);

  const [running, setRunning] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [diff, setDiff] = useState<CsvDiffPayload | null>(null);

  // 2-Folder Diff state
  const [leftFolder, setLeftFolder] = useState<string>(folderPath ?? "");
  const [rightFolder, setRightFolder] = useState<string>("");
  const [folderRunning, setFolderRunning] = useState<boolean>(false);
  const [folderDiff, setFolderDiff] = useState<FolderDiffPayload | null>(null);
  const [folderStatusFilter, setFolderStatusFilter] = useState<
    "all" | "changed" | "only_left" | "only_right" | "identical"
  >("all");
  const [folderSearch, setFolderSearch] = useState<string>("");

  // Result table filters
  const [statusFilter, setStatusFilter] = useState<
    "all" | "modified" | "added" | "removed"
  >("all");
  const [rowSearch, setRowSearch] = useState<string>("");
  const [changedColsOnly, setChangedColsOnly] = useState<boolean>(false);
  const [copiedHint, setCopiedHint] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // Pre-fill Folder A from active working folder if empty
  useEffect(() => {
    if (folderPath && !leftFolder) {
      setLeftFolder(folderPath);
    }
  }, [folderPath, leftFolder]);

  // Load headers lazily when File A changes
  useEffect(() => {
    const p = leftPath.trim();
    if (!p) {
      setLeftHeaders([]);
      return;
    }
    let cancelled = false;
    invoke<string[]>("get_csv_headers", { filePath: p })
      .then((cols) => {
        if (!cancelled) setLeftHeaders(cols);
      })
      .catch(() => {
        if (!cancelled) setLeftHeaders([]);
      });
    return () => {
      cancelled = true;
    };
  }, [leftPath]);

  // Load headers lazily when File B changes
  useEffect(() => {
    const p = rightPath.trim();
    if (!p) {
      setRightHeaders([]);
      return;
    }
    let cancelled = false;
    invoke<string[]>("get_csv_headers", { filePath: p })
      .then((cols) => {
        if (!cancelled) setRightHeaders(cols);
      })
      .catch(() => {
        if (!cancelled) setRightHeaders([]);
      });
    return () => {
      cancelled = true;
    };
  }, [rightPath]);

  const commonHeaders = useMemo(() => {
    if (leftHeaders.length === 0 || rightHeaders.length === 0) return [];
    const rightSet = new Set(rightHeaders.map((h) => h.trim().toLowerCase()));
    return leftHeaders.filter((h) => rightSet.has(h.trim().toLowerCase()));
  }, [leftHeaders, rightHeaders]);

  // Prune key columns that are no longer common when files change
  useEffect(() => {
    const commonLow = new Set(commonHeaders.map((c) => c.toLowerCase()));
    setKeyColumns((prev) => prev.filter((k) => commonLow.has(k.toLowerCase())));
  }, [commonHeaders]);

  const filteredCommonHeaders = useMemo(() => {
    const q = keySearch.trim().toLowerCase();
    if (!q) return commonHeaders;
    return commonHeaders.filter((c) => c.toLowerCase().includes(q));
  }, [commonHeaders, keySearch]);

  const toggleKeyCol = (colName: string) => {
    setKeyColumns((prev) =>
      prev.includes(colName)
        ? prev.filter((c) => c !== colName)
        : [...prev, colName]
    );
  };

  const browseCsv = async (side: "left" | "right") => {
    const picked = await open({
      multiple: false,
      directory: false,
      title:
        side === "left"
          ? "Select Baseline CSV (File A)"
          : "Select Target CSV (File B)",
      filters: [{ name: "CSV Files", extensions: ["csv", "txt"] }],
    });
    if (typeof picked === "string" && picked.trim().length > 0) {
      if (side === "left") setLeftPath(picked);
      else setRightPath(picked);
      setDiff(null);
      setError(null);
    }
  };

  const browseFolder = async (side: "left" | "right") => {
    const picked = await open({
      multiple: false,
      directory: true,
      title:
        side === "left"
          ? "Select Baseline Folder (Folder A)"
          : "Select Target Folder (Folder B)",
    });
    if (typeof picked === "string" && picked.trim().length > 0) {
      if (side === "left") setLeftFolder(picked);
      else setRightFolder(picked);
      setFolderDiff(null);
      setError(null);
    }
  };

  const runFileCompare = async (
    overrideLeft?: string,
    overrideRight?: string,
    overrideKeys?: string[]
  ) => {
    const l = (overrideLeft ?? leftPath).trim();
    const r = (overrideRight ?? rightPath).trim();
    if (!l || !r) {
      setError("Select both File A (Baseline) and File B (Target) to compare.");
      return;
    }
    setRunning(true);
    setError(null);
    setStatusMsg(null);
    try {
      const payload = await invoke<CsvDiffPayload>("compare_two_csvs", {
        leftPath: l,
        rightPath: r,
        keyColumns: overrideKeys ?? keyColumns,
        trimAndCi,
        maxDiffRows,
      });
      setDiff(payload);
      setStatusFilter("all");
      setRowSearch("");
      setSetupExpanded(false);
    } catch (err) {
      setError(String(err));
      setDiff(null);
    } finally {
      setRunning(false);
    }
  };

  const handleCompare = () => runFileCompare();

  const runFolderCompare = async (
    overrideLeft?: string,
    overrideRight?: string
  ) => {
    const l = (overrideLeft ?? leftFolder).trim();
    const r = (overrideRight ?? rightFolder).trim();
    if (!l || !r) {
      setError(
        "Select both Folder A (Baseline) and Folder B (Target) to compare."
      );
      return;
    }
    setFolderRunning(true);
    setError(null);
    setStatusMsg(null);
    try {
      const payload = await invoke<FolderDiffPayload>("compare_two_folders", {
        leftFolder: l,
        rightFolder: r,
      });
      setFolderDiff(payload);
      setFolderStatusFilter("all");
      setFolderSearch("");
      setSetupExpanded(false);
    } catch (err) {
      setError(String(err));
      setFolderDiff(null);
    } finally {
      setFolderRunning(false);
    }
  };

  const handleCompareFolders = () => runFolderCompare();

  const handleSwap = (autoRerun = false) => {
    if (compareMode === "folders") {
      const nextLeft = rightFolder;
      const nextRight = leftFolder;
      setLeftFolder(nextLeft);
      setRightFolder(nextRight);
      if (autoRerun && nextLeft.trim() && nextRight.trim()) {
        runFolderCompare(nextLeft, nextRight);
      } else {
        setFolderDiff(null);
      }
    } else {
      const nextLeft = rightPath;
      const nextRight = leftPath;
      setLeftPath(nextLeft);
      setRightPath(nextRight);
      if (autoRerun && nextLeft.trim() && nextRight.trim()) {
        runFileCompare(nextLeft, nextRight);
      } else {
        setDiff(null);
      }
    }
  };

  const handleInspectFolderPair = async (entry: FolderCsvDiffEntry) => {
    if (!entry.left_path || !entry.right_path) return;
    setLeftPath(entry.left_path);
    setRightPath(entry.right_path);
    setKeyColumns([]);
    setCompareMode("files");
    await runFileCompare(entry.left_path, entry.right_path, []);
  };

  const filteredFolderEntries = useMemo(() => {
    if (!folderDiff) return [];
    const q = folderSearch.trim().toLowerCase();
    return folderDiff.entries.filter((e) => {
      if (folderStatusFilter !== "all" && e.status !== folderStatusFilter) {
        return false;
      }
      if (q && !e.file_name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [folderDiff, folderStatusFilter, folderSearch]);

  const handleExportDiff = async (format: "csv" | "xlsx") => {
    if (!diff) return;
    const dest = await save({
      title: `Export Diff Report as ${format.toUpperCase()}`,
      defaultPath: `csv_diff_report.${format}`,
      filters: [{ name: format.toUpperCase(), extensions: [format] }],
    });
    if (!dest) return;
    try {
      const saved = await invoke<string>("export_result", {
        resultId: diff.result_id,
        destinationPath: dest,
        format,
      });
      setStatusMsg(`Exported diff report to ${saved}`);
    } catch (err) {
      setError(String(err));
    }
  };

  // Columns that actually changed in at least one modified row (for "Changed Cols Only" toggle)
  const changedColIndexSet = useMemo(() => {
    const s = new Set<number>();
    if (!diff) return s;
    for (const r of diff.rows) {
      for (const idx of r.changed_col_indices) s.add(idx);
    }
    // Always keep key columns visible so the user knows which row changed
    for (const k of diff.key_columns) {
      const ki = diff.columns.findIndex(
        (c) => c.toLowerCase() === k.toLowerCase()
      );
      if (ki >= 0) s.add(ki);
    }
    return s;
  }, [diff]);

  const visibleColIndices = useMemo(() => {
    if (!diff) return [];
    const all = diff.columns.map((_, idx) => idx);
    if (!changedColsOnly || changedColIndexSet.size === 0) return all;
    return all.filter((idx) => changedColIndexSet.has(idx));
  }, [diff, changedColsOnly, changedColIndexSet]);

  const filteredRows = useMemo(() => {
    if (!diff) return [];
    const q = rowSearch.trim().toLowerCase();
    return diff.rows.filter((r) => {
      if (statusFilter !== "all" && r.status !== statusFilter) return false;
      if (!q) return true;
      if (r.row_key.toLowerCase().includes(q)) return true;
      return (
        r.left_values.some((v) => v.toLowerCase().includes(q)) ||
        r.right_values.some((v) => v.toLowerCase().includes(q))
      );
    });
  }, [diff, statusFilter, rowSearch]);

  const copyText = (text: string) => {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopiedHint(
          `Copied: ${text.length > 40 ? `${text.slice(0, 40)}…` : text}`
        );
        setTimeout(() => setCopiedHint(null), 1800);
      })
      .catch(() => {});
  };

  const folderOptions = useMemo(
    () =>
      folderCsvs.map((f) => ({
        value: f.path,
        label: f.name,
        meta: formatBytes(f.size_bytes),
      })),
    [folderCsvs]
  );

  const hasActiveResult =
    compareMode === "folders" ? Boolean(folderDiff) : Boolean(diff);
  const showSetupForm = setupExpanded || !hasActiveResult;

  return (
    <div className="stack">
      <div
        className="card"
        style={
          !showSetupForm
            ? { padding: "10px 16px", marginBottom: 0 }
            : { marginBottom: 0 }
        }
      >
        {!showSetupForm ? (
          <div
            className="row-flex"
            style={{
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 10,
            }}
          >
            <div className="row-flex" style={{ gap: 10, flexWrap: "wrap" }}>
              <span className="row-flex" style={{ fontWeight: 700, fontSize: 13 }}>
                <GitCompare size={16} color="#38bdf8" />
                {compareMode === "folders" ? "2 Folders" : "2 Files"}
              </span>
              <span
                className="chip mono"
                style={{ fontSize: 12, color: "var(--text)" }}
                title={compareMode === "folders" ? leftFolder : leftPath}
              >
                <span className="muted">A:</span>{" "}
                {shortPathTail(
                  compareMode === "folders" ? leftFolder : leftPath
                )}
              </span>
              <span className="muted" style={{ fontSize: 12 }}>
                ↔
              </span>
              <span
                className="chip mono"
                style={{ fontSize: 12, color: "var(--text)" }}
                title={compareMode === "folders" ? rightFolder : rightPath}
              >
                <span className="muted">B:</span>{" "}
                {shortPathTail(
                  compareMode === "folders" ? rightFolder : rightPath
                )}
              </span>
              {compareMode === "files" && diff && diff.key_columns.length > 0 && (
                <span
                  className="chip mono"
                  style={{
                    fontSize: 11,
                    color: "#38bdf8",
                    borderColor: "rgba(56, 189, 248, 0.35)",
                  }}
                >
                  Keys: {diff.key_columns.join(", ")}
                </span>
              )}
            </div>

            <div className="row-flex" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn btn-sm"
                disabled={running || folderRunning}
                onClick={() => handleSwap(true)}
                title="Swap Baseline (A) and Target (B) and re-compare"
              >
                <ArrowLeftRight size={14} />
                {running || folderRunning ? "Swapping…" : "Swap A ↔ B"}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setSetupExpanded(true)}
                title="Expand to change files, folders, or key columns"
              >
                <ChevronDown size={14} />
                {compareMode === "folders"
                  ? "Change Folders"
                  : "Change Files / Keys"}
              </button>
            </div>
          </div>
        ) : (
          <>
        <div className="card-header" style={{ marginBottom: 12 }}>
          <div>
            <h2 className="card-title">
              <GitCompare size={18} color="#38bdf8" />
              Compare CSVs &amp; Folders (Diff)
            </h2>
          </div>
          {hasActiveResult && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setSetupExpanded(false)}
              title="Collapse setup panel"
            >
              <ChevronUp size={14} />
              Hide Setup
            </button>
          )}
        </div>

        {/* Prominent 2-Column Mode Selector: Compare 2 CSV Files vs Compare 2 Folders */}
        <div
          className="grid-2"
          role="tablist"
          aria-label="Comparison mode"
          style={{ gap: 10, marginBottom: 16 }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={compareMode === "files"}
            onClick={() => setCompareMode("files")}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 12,
              textAlign: "left",
              padding: "12px 16px",
              borderRadius: 10,
              cursor: "pointer",
              border:
                compareMode === "files"
                  ? "2px solid var(--accent)"
                  : "1px solid var(--border)",
              background:
                compareMode === "files"
                  ? "rgba(56, 189, 248, 0.14)"
                  : "var(--surface-alt)",
              color: "var(--text)",
              transition: "all 0.15s ease",
            }}
          >
            <div
              style={{
                width: 36,
                height: 36,
                borderRadius: 8,
                display: "grid",
                placeItems: "center",
                flexShrink: 0,
                background:
                  compareMode === "files"
                    ? "rgba(56, 189, 248, 0.22)"
                    : "rgba(148, 163, 184, 0.12)",
                color: compareMode === "files" ? "#38bdf8" : "var(--text-muted)",
              }}
            >
              <FileSpreadsheet size={19} />
            </div>
            <div>
              <div style={{ fontWeight: 700, fontSize: 14 }}>
                Compare 2 CSV Files
              </div>
              <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                Cell-level diff highlighting for modified, added, and removed rows
              </div>
            </div>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={compareMode === "folders"}
            onClick={() => setCompareMode("folders")}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 12,
              textAlign: "left",
              padding: "12px 16px",
              borderRadius: 10,
              cursor: "pointer",
              border:
                compareMode === "folders"
                  ? "2px solid var(--accent)"
                  : "1px solid var(--border)",
              background:
                compareMode === "folders"
                  ? "rgba(56, 189, 248, 0.14)"
                  : "var(--surface-alt)",
              color: "var(--text)",
              transition: "all 0.15s ease",
            }}
          >
            <div
              style={{
                width: 36,
                height: 36,
                borderRadius: 8,
                display: "grid",
                placeItems: "center",
                flexShrink: 0,
                background:
                  compareMode === "folders"
                    ? "rgba(56, 189, 248, 0.22)"
                    : "rgba(148, 163, 184, 0.12)",
                color:
                  compareMode === "folders" ? "#38bdf8" : "var(--text-muted)",
              }}
            >
              <FolderOpen size={19} />
            </div>
            <div>
              <div style={{ fontWeight: 700, fontSize: 14 }}>
                Compare 2 Folders
              </div>
              <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                Scan all CSVs across two folders and drill into any changed file
              </div>
            </div>
          </button>
        </div>

        {compareMode === "folders" ? (
          <div className="grid-2" style={{ gap: 12 }}>
            <div>
              <label className="field-label">Folder A — Baseline (Old)</label>
              <div className="row-flex" style={{ gap: 6, flexWrap: "nowrap" }}>
                <input
                  className="input mono"
                  value={leftFolder}
                  onChange={(e) => {
                    setLeftFolder(e.target.value);
                    setFolderDiff(null);
                  }}
                  placeholder="C:\data\run_before"
                />
                <button
                  type="button"
                  className="btn"
                  onClick={() => browseFolder("left")}
                >
                  <FolderOpen size={14} /> Browse…
                </button>
              </div>
            </div>
            <div>
              <label className="field-label">Folder B — Target (New)</label>
              <div className="row-flex" style={{ gap: 6, flexWrap: "nowrap" }}>
                <input
                  className="input mono"
                  value={rightFolder}
                  onChange={(e) => {
                    setRightFolder(e.target.value);
                    setFolderDiff(null);
                  }}
                  placeholder="C:\data\run_after"
                />
                <button
                  type="button"
                  className="btn"
                  onClick={() => browseFolder("right")}
                >
                  <FolderOpen size={14} /> Browse…
                </button>
              </div>
            </div>
          </div>
        ) : (
          <>

        {/* File A & File B pickers */}
        <div className="grid-2" style={{ gap: 12, marginBottom: 12 }}>
          <div>
            <label className="field-label">
              File A — Baseline (Old){" "}
              {leftHeaders.length > 0 && (
                <span className="muted">({leftHeaders.length} cols)</span>
              )}
            </label>
            <div className="row-flex" style={{ gap: 6, flexWrap: "nowrap" }}>
              <div style={{ flex: 1 }}>
                <SearchableSelect
                  options={folderOptions}
                  value={
                    folderCsvs.some((f) => f.path === leftPath) ? leftPath : ""
                  }
                  onChange={(val) => {
                    if (val) {
                      setLeftPath(val);
                      setDiff(null);
                    }
                  }}
                  disabled={folderCsvs.length === 0}
                  placeholder={
                    folderCsvs.length > 0
                      ? "-- Pick File A from working folder --"
                      : folderPath
                        ? "No CSVs in folder — click Browse"
                        : "Click Browse to pick File A"
                  }
                  searchPlaceholder="Search CSV name..."
                />
              </div>
              <button
                type="button"
                className="btn"
                onClick={() => browseCsv("left")}
              >
                <FolderOpen size={14} /> Browse…
              </button>
            </div>
            {leftPath && (
              <div className="muted mono" style={{ fontSize: 11, marginTop: 4 }}>
                {leftPath}
              </div>
            )}
          </div>

          <div>
            <label className="field-label">
              File B — Target (New){" "}
              {rightHeaders.length > 0 && (
                <span className="muted">({rightHeaders.length} cols)</span>
              )}
            </label>
            <div className="row-flex" style={{ gap: 6, flexWrap: "nowrap" }}>
              <div style={{ flex: 1 }}>
                <SearchableSelect
                  options={folderOptions}
                  value={
                    folderCsvs.some((f) => f.path === rightPath)
                      ? rightPath
                      : ""
                  }
                  onChange={(val) => {
                    if (val) {
                      setRightPath(val);
                      setDiff(null);
                    }
                  }}
                  disabled={folderCsvs.length === 0}
                  placeholder={
                    folderCsvs.length > 0
                      ? "-- Pick File B from working folder --"
                      : folderPath
                        ? "No CSVs in folder — click Browse"
                        : "Click Browse to pick File B"
                  }
                  searchPlaceholder="Search CSV name..."
                />
              </div>
              <button
                type="button"
                className="btn"
                onClick={() => browseCsv("right")}
              >
                <FolderOpen size={14} /> Browse…
              </button>
            </div>
            {rightPath && (
              <div className="muted mono" style={{ fontSize: 11, marginTop: 4 }}>
                {rightPath}
              </div>
            )}
          </div>
        </div>

        {/* Key Columns + Options */}
        {commonHeaders.length > 0 && (
          <div
            style={{
              padding: 10,
              borderRadius: 8,
              background: "var(--surface-alt)",
              border: "1px solid var(--border-subtle)",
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
              <div className="row-flex" style={{ gap: 8, flexWrap: "wrap" }}>
                <span className="field-label" style={{ marginBottom: 0 }}>
                  Match Key Columns{" "}
                  <span className="muted" style={{ fontWeight: 400 }}>
                    (optional — leave empty for Row-by-Row diff, or pick 1+ ID
                    columns for order-independent diff)
                  </span>
                </span>
                {keyColumns.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ fontSize: 11, padding: "2px 7px" }}
                    onClick={() => setKeyColumns([])}
                  >
                    Clear Keys ({keyColumns.length})
                  </button>
                )}
              </div>
              <div className="row-flex" style={{ gap: 12, fontSize: 12 }}>
                <label className="row-flex" style={{ gap: 5, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={trimAndCi}
                    onChange={(e) => setTrimAndCi(e.target.checked)}
                  />
                  Trim &amp; ignore case
                </label>
                <label className="row-flex muted" style={{ gap: 4 }}>
                  Preview cap:
                  <select
                    className="select"
                    style={{ width: 82, height: 26, fontSize: 11, padding: "2px 6px" }}
                    value={maxDiffRows}
                    onChange={(e) => setMaxDiffRows(Number(e.target.value))}
                  >
                    <option value={250}>250</option>
                    <option value={500}>500</option>
                    <option value={1000}>1,000</option>
                    <option value={3000}>3,000</option>
                  </select>
                </label>
              </div>
            </div>

            {commonHeaders.length > 10 && (
              <div
                className="row-flex"
                style={{ gap: 6, marginBottom: 6, maxWidth: 280 }}
              >
                <Search size={13} className="muted" />
                <input
                  className="input"
                  style={{ height: 26, fontSize: 11, padding: "2px 8px" }}
                  value={keySearch}
                  onChange={(e) => setKeySearch(e.target.value)}
                  placeholder="Filter common columns..."
                />
              </div>
            )}

            <div
              className="chip-list"
              style={{ maxHeight: 88, overflowY: "auto", marginTop: 0 }}
            >
              {filteredCommonHeaders.map((colName) => {
                const selected = keyColumns.includes(colName);
                return (
                  <button
                    key={colName}
                    type="button"
                    className="chip mono"
                    onClick={() => toggleKeyCol(colName)}
                    style={{
                      cursor: "pointer",
                      fontSize: 11,
                      padding: "2px 8px",
                      border: selected
                        ? "1px solid var(--accent)"
                        : "1px solid var(--border)",
                      background: selected
                        ? "rgba(56, 189, 248, 0.2)"
                        : undefined,
                      color: selected ? "#38bdf8" : "var(--text)",
                    }}
                  >
                    {selected ? "✓ " : ""}
                    {colName}
                  </button>
                );
              })}
            </div>
          </div>
        )}
          </>
        )}

        {/* Prominent Primary Action Bar right below the inputs */}
        <div
          className="row-flex"
          style={{
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 10,
            marginTop: 14,
            paddingTop: 14,
            borderTop: "1px solid var(--border-subtle)",
          }}
        >
          <div className="row-flex" style={{ gap: 10, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn"
              style={{ padding: "8px 14px", fontSize: 13 }}
              onClick={() => handleSwap(false)}
              disabled={
                compareMode === "folders"
                  ? !leftFolder && !rightFolder
                  : !leftPath && !rightPath
              }
              title="Swap Baseline (A) and Target (B)"
            >
              <ArrowLeftRight size={15} />
              Swap A ↔ B
            </button>
            <span className="muted" style={{ fontSize: 12 }}>
              {compareMode === "folders"
                ? !leftFolder.trim() || !rightFolder.trim()
                  ? "Select both Folder A and Folder B to run folder comparison."
                  : "Ready to scan and compare all CSV files in both folders."
                : !leftPath.trim() || !rightPath.trim()
                  ? "Select both File A and File B to compare."
                  : keyColumns.length > 0
                    ? `Key-based diff on: ${keyColumns.join(", ")}`
                    : "Row-by-row diff (optional: pick Match Key Columns above for order-independent matching)."}
            </span>
          </div>

          {compareMode === "folders" ? (
            <button
              type="button"
              className="btn btn-primary"
              style={{
                padding: "10px 22px",
                fontSize: 14,
                fontWeight: 700,
              }}
              onClick={handleCompareFolders}
              disabled={
                folderRunning || !leftFolder.trim() || !rightFolder.trim()
              }
            >
              <Play size={16} />
              {folderRunning ? "Comparing Folders…" : "Compare Folders"}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              style={{
                padding: "10px 22px",
                fontSize: 14,
                fontWeight: 700,
              }}
              onClick={handleCompare}
              disabled={running || !leftPath.trim() || !rightPath.trim()}
            >
              <Play size={16} />
              {running ? "Comparing…" : "Compare CSVs"}
            </button>
          )}
        </div>
          </>
        )}
      </div>

      {error && <div className="alert alert-err">{error}</div>}
      {statusMsg && <div className="alert alert-ok">{statusMsg}</div>}

      {/* Folder Diff Results */}
      {compareMode === "folders" && folderDiff && (
        <div className="card" style={{ marginBottom: 0 }}>
          <div className="kpi-grid" style={{ marginBottom: 12 }}>
            <div className="kpi">
              <div className="kpi-label">Changed Files</div>
              <div
                className="kpi-val"
                style={{
                  color:
                    folderDiff.changed_count > 0 ? "#fbbf24" : "var(--success)",
                }}
              >
                {folderDiff.changed_count.toLocaleString()}
              </div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Only in Folder B (+)</div>
              <div
                className="kpi-val"
                style={{
                  color:
                    folderDiff.only_right_count > 0
                      ? "#4ade80"
                      : "var(--text-muted)",
                }}
              >
                +{folderDiff.only_right_count.toLocaleString()}
              </div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Only in Folder A (−)</div>
              <div
                className="kpi-val"
                style={{
                  color:
                    folderDiff.only_left_count > 0
                      ? "#fb7185"
                      : "var(--text-muted)",
                }}
              >
                -{folderDiff.only_left_count.toLocaleString()}
              </div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Identical Files</div>
              <div className="kpi-val" style={{ color: "var(--success)" }}>
                {folderDiff.identical_count.toLocaleString()}
              </div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Scan Time</div>
              <div className="kpi-val">{folderDiff.duration_ms} ms</div>
            </div>
          </div>

          <div
            className="row-flex"
            style={{
              justifyContent: "space-between",
              marginBottom: 10,
              flexWrap: "wrap",
              gap: 8,
            }}
          >
            <div className="row-flex" style={{ gap: 6, flexWrap: "wrap" }}>
              {(
                [
                  ["all", `All (${folderDiff.total_files})`],
                  ["changed", `Changed (${folderDiff.changed_count})`],
                  ["only_right", `Only in B (${folderDiff.only_right_count})`],
                  ["only_left", `Only in A (${folderDiff.only_left_count})`],
                  ["identical", `Identical (${folderDiff.identical_count})`],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  className={`btn btn-sm ${folderStatusFilter === val ? "btn-primary" : ""}`}
                  onClick={() => setFolderStatusFilter(val)}
                >
                  {label}
                </button>
              ))}
              <div className="row-flex" style={{ gap: 4, marginLeft: 4 }}>
                <Search size={13} className="muted" />
                <input
                  className="input"
                  style={{ width: 190, height: 28, fontSize: 12 }}
                  value={folderSearch}
                  onChange={(e) => setFolderSearch(e.target.value)}
                  placeholder="Filter CSV filename..."
                />
              </div>
            </div>
          </div>

          {folderDiff.entries.length === 0 ? (
            <div className="muted" style={{ padding: 14, textAlign: "center" }}>
              No `.csv` files found in either folder.
            </div>
          ) : (
            <div className="vtable-scroll">
              <table className="table mono" style={{ fontSize: 12 }}>
                <thead>
                  <tr>
                    <th style={{ width: 105 }}>Status</th>
                    <th>CSV Filename</th>
                    <th>Size (A → B)</th>
                    <th>Rows (A → B)</th>
                    <th>Column Schema Diff</th>
                    <th style={{ width: 125 }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredFolderEntries.map((entry) => {
                    const rowBg =
                      entry.status === "changed"
                        ? "rgba(251, 191, 36, 0.06)"
                        : entry.status === "only_right"
                          ? "rgba(34, 197, 94, 0.09)"
                          : entry.status === "only_left"
                            ? "rgba(244, 63, 94, 0.09)"
                            : undefined;
                    const rowDelta =
                      entry.left_row_count != null &&
                      entry.right_row_count != null
                        ? entry.right_row_count - entry.left_row_count
                        : null;

                    return (
                      <tr key={entry.file_name} style={{ background: rowBg }}>
                        <td style={{ whiteSpace: "nowrap" }}>
                          {entry.status === "changed" ? (
                            <span className="badge badge-warn">~ Changed</span>
                          ) : entry.status === "only_right" ? (
                            <span className="badge badge-ok">+ Only in B</span>
                          ) : entry.status === "only_left" ? (
                            <span className="badge badge-err">− Only in A</span>
                          ) : (
                            <span className="badge badge-ok">✓ Identical</span>
                          )}
                        </td>
                        <td style={{ fontWeight: 600 }}>{entry.file_name}</td>
                        <td className="muted" style={{ whiteSpace: "nowrap" }}>
                          {entry.left_size_bytes != null
                            ? formatBytes(entry.left_size_bytes)
                            : "—"}
                          {" → "}
                          {entry.right_size_bytes != null
                            ? formatBytes(entry.right_size_bytes)
                            : "—"}
                        </td>
                        <td style={{ whiteSpace: "nowrap" }}>
                          {entry.left_row_count != null &&
                          entry.right_row_count != null ? (
                            <>
                              {entry.left_row_count.toLocaleString()} →{" "}
                              {entry.right_row_count.toLocaleString()}
                              {rowDelta !== null && rowDelta !== 0 && (
                                <span
                                  style={{
                                    marginLeft: 6,
                                    color:
                                      rowDelta > 0 ? "#4ade80" : "#fb7185",
                                  }}
                                >
                                  ({rowDelta > 0 ? "+" : ""}
                                  {rowDelta.toLocaleString()})
                                </span>
                              )}
                            </>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td>
                          {entry.added_columns.length === 0 &&
                          entry.removed_columns.length === 0 ? (
                            <span className="muted">Same columns</span>
                          ) : (
                            <div className="row-flex" style={{ gap: 6, flexWrap: "wrap" }}>
                              {entry.removed_columns.map((c) => (
                                <span
                                  key={`r-${c}`}
                                  className="chip"
                                  style={{
                                    fontSize: 10,
                                    color: "#fda4af",
                                    borderColor: "rgba(244, 63, 94, 0.45)",
                                  }}
                                >
                                  − {c}
                                </span>
                              ))}
                              {entry.added_columns.map((c) => (
                                <span
                                  key={`a-${c}`}
                                  className="chip"
                                  style={{
                                    fontSize: 10,
                                    color: "#86efac",
                                    borderColor: "rgba(34, 197, 94, 0.45)",
                                  }}
                                >
                                  + {c}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td>
                          {entry.left_path && entry.right_path ? (
                            <button
                              type="button"
                              className={`btn btn-sm ${entry.status === "changed" ? "btn-primary" : ""}`}
                              style={{ fontSize: 11, padding: "3px 8px" }}
                              onClick={() => handleInspectFolderPair(entry)}
                            >
                              Inspect Diff <ArrowRight size={12} />
                            </button>
                          ) : (
                            <span className="muted" style={{ fontSize: 11 }}>
                              Single side
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* 2-File Diff Results */}
      {compareMode === "files" && diff && (
        <div className="card" style={{ marginBottom: 0 }}>
          {/* KPI Summary (clickable to filter) */}
          <div className="kpi-grid" style={{ marginBottom: 12 }}>
            <div
              className="kpi"
              role="button"
              tabIndex={0}
              onClick={() =>
                setStatusFilter((prev) =>
                  prev === "modified" ? "all" : "modified"
                )
              }
              title="Click to filter Modified rows"
              style={{
                cursor: "pointer",
                borderColor:
                  statusFilter === "modified" ? "#fbbf24" : undefined,
                background:
                  statusFilter === "modified"
                    ? "rgba(251, 191, 36, 0.1)"
                    : undefined,
              }}
            >
              <div className="kpi-label">Modified Rows</div>
              <div
                className="kpi-val"
                style={{
                  color: diff.modified_count > 0 ? "#fbbf24" : "var(--success)",
                }}
              >
                {diff.modified_count.toLocaleString()}
              </div>
            </div>
            <div
              className="kpi"
              role="button"
              tabIndex={0}
              onClick={() =>
                setStatusFilter((prev) => (prev === "added" ? "all" : "added"))
              }
              title="Click to filter Added rows"
              style={{
                cursor: "pointer",
                borderColor: statusFilter === "added" ? "#4ade80" : undefined,
                background:
                  statusFilter === "added"
                    ? "rgba(74, 222, 128, 0.1)"
                    : undefined,
              }}
            >
              <div className="kpi-label">Added in B (+)</div>
              <div
                className="kpi-val"
                style={{
                  color: diff.added_count > 0 ? "#4ade80" : "var(--text-muted)",
                }}
              >
                +{diff.added_count.toLocaleString()}
              </div>
            </div>
            <div
              className="kpi"
              role="button"
              tabIndex={0}
              onClick={() =>
                setStatusFilter((prev) =>
                  prev === "removed" ? "all" : "removed"
                )
              }
              title="Click to filter Removed rows"
              style={{
                cursor: "pointer",
                borderColor: statusFilter === "removed" ? "#fb7185" : undefined,
                background:
                  statusFilter === "removed"
                    ? "rgba(251, 113, 133, 0.1)"
                    : undefined,
              }}
            >
              <div className="kpi-label">Removed from A (−)</div>
              <div
                className="kpi-val"
                style={{
                  color:
                    diff.removed_count > 0 ? "#fb7185" : "var(--text-muted)",
                }}
              >
                -{diff.removed_count.toLocaleString()}
              </div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Unchanged Rows</div>
              <div className="kpi-val" style={{ color: "var(--success)" }}>
                {diff.unchanged_count.toLocaleString()}
              </div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Compare Time</div>
              <div className="kpi-val">{diff.duration_ms} ms</div>
            </div>
          </div>

          {/* Schema differences if any */}
          {(diff.only_in_left_columns.length > 0 ||
            diff.only_in_right_columns.length > 0) && (
            <div
              className="report-card"
              style={{
                marginBottom: 12,
                borderColor: "rgba(251, 191, 36, 0.45)",
                background: "rgba(251, 191, 36, 0.06)",
                fontSize: 12,
              }}
            >
              <div style={{ fontWeight: 600, marginBottom: 4 }}>
                Schema Differences Detected
              </div>
              {diff.only_in_left_columns.length > 0 && (
                <div>
                  <span style={{ color: "#fb7185" }}>Only in File A:</span>{" "}
                  <span className="mono">
                    {diff.only_in_left_columns.join(", ")}
                  </span>
                </div>
              )}
              {diff.only_in_right_columns.length > 0 && (
                <div>
                  <span style={{ color: "#4ade80" }}>Only in File B:</span>{" "}
                  <span className="mono">
                    {diff.only_in_right_columns.join(", ")}
                  </span>
                </div>
              )}
            </div>
          )}

          {diff.total_diff_rows === 0 ? (
            <div
              className="alert alert-ok row-flex"
              style={{ justifyContent: "center", padding: 18 }}
            >
              <CheckCircle2 size={18} />
              <strong>
                No differences found! Both CSV files are identical across all{" "}
                {diff.unchanged_count.toLocaleString()} rows and{" "}
                {diff.columns.length} common columns.
              </strong>
            </div>
          ) : (
            <>
              {/* Filter + Export toolbar */}
              <div
                className="row-flex"
                style={{
                  justifyContent: "space-between",
                  marginBottom: 12,
                  flexWrap: "wrap",
                  gap: 10,
                }}
              >
                <div className="row-flex" style={{ gap: 8, flexWrap: "wrap" }}>
                  {(
                    [
                      ["all", `All Diffs (${diff.total_diff_rows})`],
                      ["modified", `Modified (${diff.modified_count})`],
                      ["added", `Added (${diff.added_count})`],
                      ["removed", `Removed (${diff.removed_count})`],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`btn ${statusFilter === val ? "btn-primary" : ""}`}
                      style={{ padding: "6px 12px", fontSize: 12.5 }}
                      onClick={() => setStatusFilter(val)}
                    >
                      {label}
                    </button>
                  ))}

                  <div className="row-flex" style={{ gap: 5, marginLeft: 4 }}>
                    <Search size={14} className="muted" />
                    <input
                      className="input"
                      style={{ width: 200, height: 32, fontSize: 12.5 }}
                      value={rowSearch}
                      onChange={(e) => setRowSearch(e.target.value)}
                      placeholder="Search diff rows..."
                    />
                  </div>

                  <label
                    className="row-flex muted"
                    style={{ fontSize: 12.5, gap: 6, cursor: "pointer" }}
                  >
                    <input
                      type="checkbox"
                      checked={changedColsOnly}
                      onChange={(e) => setChangedColsOnly(e.target.checked)}
                    />
                    Changed columns only
                  </label>
                </div>

                <div className="row-flex" style={{ gap: 8 }}>
                  {copiedHint && (
                    <span
                      className="chip mono"
                      style={{ fontSize: 11, color: "#38bdf8" }}
                    >
                      {copiedHint}
                    </span>
                  )}
                  <button
                    type="button"
                    className="btn"
                    style={{ padding: "6px 12px", fontSize: 12.5 }}
                    onClick={() => handleExportDiff("csv")}
                  >
                    <Download size={14} /> Export Diff CSV
                  </button>
                  <button
                    type="button"
                    className="btn"
                    style={{ padding: "6px 12px", fontSize: 12.5 }}
                    onClick={() => handleExportDiff("xlsx")}
                  >
                    <Download size={14} /> Export Diff Excel
                  </button>
                </div>
              </div>

              {diff.truncated && (
                <div className="muted" style={{ fontSize: 11, marginBottom: 6 }}>
                  Showing up to {maxDiffRows.toLocaleString()} preview rows per
                  status ({diff.rows.length.toLocaleString()} of{" "}
                  {diff.total_diff_rows.toLocaleString()} total diff rows;
                  Export CSV / Excel contains all{" "}
                  {diff.total_diff_rows.toLocaleString()} diff rows).
                </div>
              )}

              {/* Highlighted Diff Table */}
              <div
                ref={scrollRef}
                className="vtable-scroll"
                onWheel={(e) => {
                  if (e.shiftKey && scrollRef.current && e.deltaY !== 0) {
                    e.preventDefault();
                    scrollRef.current.scrollLeft += e.deltaY;
                  }
                }}
              >
                <table className="table mono" style={{ fontSize: 12 }}>
                  <thead>
                    <tr>
                      <th style={{ width: 92 }}>Status</th>
                      <th style={{ width: 88 }}>Row A / B</th>
                      {visibleColIndices.map((ci) => {
                        const colName = diff.columns[ci];
                        const isKey = diff.key_columns.some(
                          (k) => k.toLowerCase() === colName.toLowerCase()
                        );
                        return (
                          <th key={ci} style={{ whiteSpace: "nowrap" }}>
                            {isKey ? "🔑 " : ""}
                            {colName}
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRows.map((row, rIdx) => {
                      const rowBg =
                        row.status === "added"
                          ? "rgba(34, 197, 94, 0.10)"
                          : row.status === "removed"
                            ? "rgba(244, 63, 94, 0.10)"
                            : "rgba(251, 191, 36, 0.05)";
                      const changedSet = new Set(row.changed_col_indices);

                      return (
                        <tr key={rIdx} style={{ background: rowBg }}>
                          <td style={{ whiteSpace: "nowrap" }}>
                            {row.status === "added" ? (
                              <span className="badge badge-ok">+ Added</span>
                            ) : row.status === "removed" ? (
                              <span className="badge badge-err">− Removed</span>
                            ) : (
                              <span className="badge badge-warn">
                                ~ Modified
                              </span>
                            )}
                          </td>
                          <td className="muted" style={{ whiteSpace: "nowrap" }}>
                            {row.left_row_num ?? "—"} /{" "}
                            {row.right_row_num ?? "—"}
                          </td>
                          {visibleColIndices.map((ci) => {
                            const lVal = row.left_values[ci] ?? "";
                            const rVal = row.right_values[ci] ?? "";

                            if (row.status === "modified" && changedSet.has(ci)) {
                              return (
                                <td
                                  key={ci}
                                  style={{
                                    background: "rgba(251, 191, 36, 0.18)",
                                    borderLeft:
                                      "2px solid rgba(251, 191, 36, 0.7)",
                                    cursor: "pointer",
                                    whiteSpace: "nowrap",
                                  }}
                                  title={`File A: ${lVal || "<empty>"}\nFile B: ${rVal || "<empty>"}\nClick to copy`}
                                  onClick={() => copyText(`${lVal} -> ${rVal}`)}
                                >
                                  <span
                                    style={{
                                      color: "#fda4af",
                                      textDecoration: "line-through",
                                      opacity: 0.9,
                                    }}
                                  >
                                    {lVal || "∅"}
                                  </span>
                                  <span
                                    className="muted"
                                    style={{ margin: "0 5px" }}
                                  >
                                    →
                                  </span>
                                  <span
                                    style={{
                                      color: "#86efac",
                                      fontWeight: 600,
                                    }}
                                  >
                                    {rVal || "∅"}
                                  </span>
                                </td>
                              );
                            }

                            const display =
                              row.status === "removed" ? lVal : rVal;
                            return (
                              <td
                                key={ci}
                                style={{
                                  whiteSpace: "nowrap",
                                  cursor: "pointer",
                                  color:
                                    row.status === "added"
                                      ? "#bbf7d0"
                                      : row.status === "removed"
                                        ? "#fecdd3"
                                        : undefined,
                                }}
                                title={display}
                                onClick={() => copyText(display)}
                              >
                                {display}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
