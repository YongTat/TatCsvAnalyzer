import React, { useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  Download,
  FolderOpen,
  Layers,
  Search,
  X,
} from "lucide-react";
import { ConcatCsvResultPayload, FolderCsvEntry } from "../types";

interface CombineCsvModalProps {
  isOpen: boolean;
  folderCsvs: FolderCsvEntry[];
  onClose: () => void;
  onCombined: (result: ConcatCsvResultPayload) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function baseName(path: string): string {
  const parts = path.split(/[/\\]/);
  return parts[parts.length - 1] || path;
}

export const CombineCsvModal: React.FC<CombineCsvModalProps> = ({
  isOpen,
  folderCsvs,
  onClose,
  onCombined,
}) => {
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [search, setSearch] = useState<string>("");
  const [tableName, setTableName] = useState<string>("combined_data");
  const [addSourceCol, setAddSourceCol] = useState<boolean>(true);
  const [ignoreCase, setIgnoreCase] = useState<boolean>(true);
  const [running, setRunning] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const filteredFolderCsvs = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return folderCsvs;
    return folderCsvs.filter((f) => f.name.toLowerCase().includes(q));
  }, [folderCsvs, search]);

  if (!isOpen) return null;

  const togglePath = (path: string) => {
    setError(null);
    setSelectedPaths((prev) =>
      prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]
    );
  };

  const handleBrowseMore = async () => {
    const picked = await open({
      multiple: true,
      directory: false,
      title: "Select CSV files to combine",
      filters: [{ name: "CSV Files", extensions: ["csv", "txt"] }],
    });
    if (!picked) return;
    const list = Array.isArray(picked) ? picked : [picked];
    setSelectedPaths((prev) => {
      const next = [...prev];
      for (const p of list) {
        if (p && !next.includes(p)) next.push(p);
      }
      return next;
    });
    setError(null);
  };

  const runCombine = async (exportImmediately: boolean) => {
    if (selectedPaths.length < 2) {
      setError("Select at least 2 CSV files to combine.");
      return;
    }
    setRunning(true);
    setError(null);
    setStatusMsg(null);
    try {
      const rawResult = await invoke<ConcatCsvResultPayload>(
        "concat_matching_csvs",
        {
          csvPaths: selectedPaths,
          addSourceColumn: addSourceCol,
          ignoreCase,
        }
      );

      const cleanName =
        tableName.trim().replace(/\.csv$/i, "") ||
        `combined_${rawResult.file_count}_files`;
      const result: ConcatCsvResultPayload = {
        ...rawResult,
        profile: {
          ...rawResult.profile,
          file_name: cleanName,
        },
      };

      if (exportImmediately) {
        const dest = await save({
          title: "Save Combined CSV",
          defaultPath: `${cleanName}.csv`,
          filters: [{ name: "CSV", extensions: ["csv"] }],
        });
        if (dest) {
          const savedPath = await invoke<string>("export_result", {
            resultId: result.profile.result_id,
            destinationPath: dest,
            format: "csv",
          });
          setStatusMsg(
            `Combined ${result.file_count} files (${result.profile.row_count.toLocaleString()} rows) and saved to ${savedPath}`
          );
        }
      }

      onCombined(result);
      if (!exportImmediately) {
        onClose();
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-panel"
        style={{ maxWidth: 680, width: "92vw" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="row-flex"
          style={{ justifyContent: "space-between", marginBottom: 10 }}
        >
          <div>
            <h2 className="card-title row-flex">
              <Layers size={17} color="#38bdf8" />
              Combine Multiple CSVs (Append Rows)
            </h2>
            <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
              Stack 2+ CSV files with matching columns into a single CSV
              (column order is aligned automatically).
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={onClose}
            aria-label="Close"
          >
            <X size={14} />
          </button>
        </div>

        {/* Selected files chips */}
        <div
          style={{
            padding: 10,
            borderRadius: 8,
            background: "rgba(15, 23, 42, 0.45)",
            border: "1px solid var(--border-subtle)",
            marginBottom: 10,
          }}
        >
          <div
            className="row-flex"
            style={{ justifyContent: "space-between", marginBottom: 6 }}
          >
            <span className="field-label" style={{ marginBottom: 0 }}>
              Selected Files ({selectedPaths.length})
            </span>
            <div className="row-flex" style={{ gap: 6 }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={handleBrowseMore}
              >
                <FolderOpen size={13} />
                Browse CSVs…
              </button>
              {selectedPaths.length > 0 && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setSelectedPaths([])}
                >
                  Clear
                </button>
              )}
            </div>
          </div>
          {selectedPaths.length === 0 ? (
            <div className="muted" style={{ fontSize: 12 }}>
              Check 2 or more files below (or click Browse CSVs…).
            </div>
          ) : (
            <div className="row-flex" style={{ flexWrap: "wrap", gap: 6 }}>
              {selectedPaths.map((p, idx) => (
                <span
                  key={p}
                  className="chip mono"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    border: "1px solid var(--accent)",
                  }}
                  title={p}
                >
                  <span className="muted">{idx + 1}.</span>
                  {baseName(p)}
                  <button
                    type="button"
                    onClick={() => togglePath(p)}
                    style={{
                      background: "none",
                      border: "none",
                      color: "var(--text-muted)",
                      cursor: "pointer",
                      padding: 0,
                      display: "inline-flex",
                    }}
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>

        {/* Working Folder CSV checklist */}
        {folderCsvs.length > 0 && (
          <div style={{ marginBottom: 12 }}>
            <div
              className="row-flex"
              style={{
                justifyContent: "space-between",
                marginBottom: 6,
                gap: 8,
              }}
            >
              <span className="field-label" style={{ marginBottom: 0 }}>
                Working Folder CSVs ({filteredFolderCsvs.length} /{" "}
                {folderCsvs.length})
              </span>
              <div
                className="row-flex"
                style={{
                  gap: 6,
                  padding: "3px 8px",
                  borderRadius: 6,
                  border: "1px solid var(--border)",
                  background: "var(--bg)",
                }}
              >
                <Search size={12} color="#94a3b8" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter file name..."
                  style={{
                    background: "transparent",
                    border: "none",
                    outline: "none",
                    color: "var(--text)",
                    fontSize: 12,
                    width: 180,
                    fontFamily: "var(--font-mono)",
                  }}
                />
              </div>
            </div>

            <div
              style={{
                maxHeight: 220,
                overflowY: "auto",
                border: "1px solid var(--border-subtle)",
                borderRadius: 8,
                background: "var(--bg)",
              }}
            >
              {filteredFolderCsvs.map((f) => {
                const checked = selectedPaths.includes(f.path);
                return (
                  <label
                    key={f.path}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      padding: "6px 10px",
                      borderBottom: "1px solid rgba(51, 65, 85, 0.3)",
                      cursor: "pointer",
                      background: checked
                        ? "rgba(56, 189, 248, 0.1)"
                        : "transparent",
                      fontSize: 12,
                    }}
                  >
                    <span className="row-flex" style={{ gap: 8 }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => togglePath(f.path)}
                      />
                      <span className="mono">{f.name}</span>
                    </span>
                    <span className="muted mono" style={{ fontSize: 11 }}>
                      {formatBytes(f.size_bytes)}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        )}

        {/* Output SQL Table / Tab Name */}
        <div style={{ marginBottom: 12 }}>
          <label className="field-label" style={{ marginBottom: 4 }}>
            SQL Table / Tab Name
          </label>
          <input
            className="input mono"
            value={tableName}
            onChange={(e) => setTableName(e.target.value)}
            placeholder="e.g. combined_orders"
            style={{ fontSize: 12 }}
          />
          <div className="muted" style={{ fontSize: 11, marginTop: 3 }}>
            Use this name in SQL queries (e.g.{" "}
            <code className="mono">
              SELECT * FROM {tableName.trim() || "combined_data"}
            </code>
            ) — you can also rename it anytime in the SQL Query tab.
          </div>
        </div>

        {/* Options */}
        <div
          className="row-flex"
          style={{ gap: 16, marginBottom: 12, flexWrap: "wrap", fontSize: 12 }}
        >
          <label className="row-flex" style={{ gap: 6, cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={addSourceCol}
              onChange={(e) => setAddSourceCol(e.target.checked)}
            />
            Add <code className="mono">__source_file</code> column
          </label>
          <label className="row-flex" style={{ gap: 6, cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={ignoreCase}
              onChange={(e) => setIgnoreCase(e.target.checked)}
            />
            Case-insensitive column matching
          </label>
        </div>

        {error && (
          <div className="alert alert-err" style={{ marginBottom: 10 }}>
            {error}
          </div>
        )}
        {statusMsg && (
          <div className="alert alert-ok" style={{ marginBottom: 10 }}>
            {statusMsg}
          </div>
        )}

        <div
          className="row-flex"
          style={{ justifyContent: "flex-end", gap: 8 }}
        >
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn"
            disabled={running || selectedPaths.length < 2}
            onClick={() => runCombine(true)}
          >
            <Download size={14} />
            {running ? "Combining…" : "Combine & Export CSV…"}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={running || selectedPaths.length < 2}
            onClick={() => runCombine(false)}
          >
            <Layers size={14} />
            {running ? "Combining…" : "Combine & Open in Explorer"}
          </button>
        </div>
      </div>
    </div>
  );
};
