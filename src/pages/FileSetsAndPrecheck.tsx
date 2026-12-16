import React, { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  CheckCircle2,
  FolderSync,
  Play,
  XCircle,
} from "lucide-react";
import {
  FolderCsvEntry,
  PrecheckReport,
  SessionContext,
  WorkspaceConfigPayload,
} from "../types";

interface FileSetsAndPrecheckProps {
  workspace: WorkspaceConfigPayload | null;
  session: SessionContext;
  folderCsvs: FolderCsvEntry[];
  onOpenPrompt: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const FileSetsAndPrecheck: React.FC<FileSetsAndPrecheckProps> = ({
  workspace,
  session,
  folderCsvs,
  onOpenPrompt,
}) => {
  const [reports, setReports] = useState<PrecheckReport[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const assignedEntries = Object.entries(session.slot_files).filter(
    ([, path]) => path && path.trim().length > 0
  );
  const assignedPathSet = new Set(
    assignedEntries.map(([, p]) => p.toLowerCase())
  );

  const handleRunPrecheck = async () => {
    if (!session.active_file_set) {
      onOpenPrompt();
      return;
    }
    setRunning(true);
    setError(null);
    try {
      const result = await invoke<PrecheckReport[]>("run_precheck", {
        configDir: workspace?.config_dir ?? null,
        activeFileSet: session.active_file_set,
        slotFileMap: session.slot_files,
      });
      setReports(result);
    } catch (err) {
      setError(String(err));
    } finally {
      setRunning(false);
    }
  };

  return (
    <div>
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Active File Set &amp; Workspace Folder</h2>
            <div className="muted" style={{ fontSize: 12 }}>
              Config directory:{" "}
              <span className="mono">
                {workspace?.config_dir ?? "Not loaded"}
              </span>
            </div>
          </div>
          <div className="row-flex">
            <button className="btn" onClick={onOpenPrompt}>
              <FolderSync size={15} />
              Change File Set / Folder
            </button>
            <button
              className="btn btn-primary"
              onClick={handleRunPrecheck}
              disabled={running || !session.active_file_set}
            >
              <Play size={15} />
              {running ? "Running Pre-Check..." : "Run Pre-Analysis Check"}
            </button>
          </div>
        </div>

        <div className="grid-2">
          <div className="report-card" style={{ marginBottom: 0 }}>
            <div className="field-label">Selected File Set</div>
            <div style={{ fontSize: 15, fontWeight: 600 }}>
              {session.active_file_set ?? "Not selected"}
            </div>
            {session.active_file_set &&
              workspace?.file_sets.file_sets[session.active_file_set] && (
                <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                  {
                    workspace.file_sets.file_sets[session.active_file_set]
                      .description
                  }
                </div>
              )}
          </div>

          <div className="report-card" style={{ marginBottom: 0 }}>
            <div className="field-label">Working Folder</div>
            <div className="mono" style={{ wordBreak: "break-all" }}>
              {session.folder_path ?? "Not selected"}
            </div>
          </div>
        </div>

        <div style={{ marginTop: 14 }}>
          <div className="field-label">
            Assigned CSV Slots ({assignedEntries.length})
          </div>
          {assignedEntries.length === 0 ? (
            <div className="muted" style={{ fontSize: 13 }}>
              No CSV files assigned yet. Click &quot;Change File Set / Folder&quot;
              to bind files to slots.
            </div>
          ) : (
            <div className="chip-list">
              {assignedEntries.map(([slotKey, filePath]) => (
                <div key={slotKey} className="chip" title={filePath}>
                  <strong>{slotKey}</strong>: {filePath}
                </div>
              ))}
            </div>
          )}
        </div>

        {folderCsvs.length > 0 && (
          <div style={{ marginTop: 14 }}>
            <div className="field-label">
              All CSV Files in Working Folder ({folderCsvs.length})
            </div>
            <div className="chip-list">
              {folderCsvs.map((f) => {
                const isAssigned = assignedPathSet.has(f.path.toLowerCase());
                return (
                  <div
                    key={f.path}
                    className="chip"
                    title={f.path}
                    style={
                      isAssigned
                        ? {
                            border: "1px solid rgba(34, 197, 94, 0.45)",
                            background: "rgba(34, 197, 94, 0.12)",
                          }
                        : undefined
                    }
                  >
                    {f.name}{" "}
                    <span className="muted">({formatBytes(f.size_bytes)})</span>
                    {isAssigned && (
                      <span
                        style={{
                          marginLeft: 6,
                          color: "var(--success)",
                          fontWeight: 600,
                        }}
                      >
                        assigned
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {error && <div className="alert alert-err">{error}</div>}

      <div className="card">
        <div className="card-header">
          <h2 className="card-title">Pre-Analysis Reports</h2>
          {reports.length > 0 && (
            <span className="muted" style={{ fontSize: 12 }}>
              {reports.filter((r) => r.passed).length} / {reports.length} passed
            </span>
          )}
        </div>

        {reports.length === 0 ? (
          <div className="muted" style={{ padding: "12px 0" }}>
            Click &quot;Run Pre-Analysis Check&quot; to inspect CSV headers,
            verify required columns, and scan for unmatched left keys and
            duplicate right keys via Polars.
          </div>
        ) : (
          reports.map((report) => (
            <div key={report.rule_name} className="report-card">
              <div
                className="row-flex"
                style={{ justifyContent: "space-between", marginBottom: 8 }}
              >
                <div className="mono" style={{ fontWeight: 700, fontSize: 13 }}>
                  {report.rule_name}
                </div>
                {report.passed ? (
                  <span className="badge badge-ok">
                    <CheckCircle2 size={12} /> Passed
                  </span>
                ) : report.missing_left_columns.length > 0 ||
                  report.missing_right_columns.length > 0 ? (
                  <span className="badge badge-err">
                    <XCircle size={12} /> Missing Columns
                  </span>
                ) : (
                  <span className="badge badge-warn">
                    <AlertTriangle size={12} /> Warnings Found
                  </span>
                )}
              </div>

              {report.missing_left_columns.length > 0 && (
                <div style={{ marginBottom: 6 }}>
                  <span className="badge badge-err">Missing Left Columns</span>
                  <div className="chip-list">
                    {report.missing_left_columns.map((c) => (
                      <span key={c} className="chip">
                        {c}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {report.missing_right_columns.length > 0 && (
                <div style={{ marginBottom: 6 }}>
                  <span className="badge badge-err">Missing Right Columns</span>
                  <div className="chip-list">
                    {report.missing_right_columns.map((c) => (
                      <span key={c} className="chip">
                        {c}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {!report.rule_name.startsWith("slot:") && (
                <div className="row-flex" style={{ marginTop: 6, fontSize: 12 }}>
                  <div>
                    Unmatched Left Keys:{" "}
                    <strong
                      style={{
                        color:
                          report.unmatched_left_key_count > 0
                            ? "var(--warn)"
                            : "var(--success)",
                      }}
                    >
                      {report.unmatched_left_key_count.toLocaleString()}
                    </strong>
                  </div>
                  <div>
                    Duplicate Right Key Groups:{" "}
                    <strong
                      style={{
                        color:
                          report.duplicate_right_key_count > 0
                            ? "var(--warn)"
                            : "var(--success)",
                      }}
                    >
                      {report.duplicate_right_key_count.toLocaleString()}
                    </strong>
                  </div>
                </div>
              )}

              {report.sample_unmatched_keys.length > 0 && (
                <div style={{ marginTop: 8 }}>
                  <div className="muted" style={{ fontSize: 11 }}>
                    Sample Unmatched Left Keys ({report.sample_unmatched_keys.length}):
                  </div>
                  <div className="chip-list">
                    {report.sample_unmatched_keys.map((k, idx) => (
                      <span key={`${k}-${idx}`} className="chip">
                        {k}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {report.warnings.length > 0 && (
                <div style={{ marginTop: 8 }}>
                  {report.warnings.map((w, idx) => (
                    <div
                      key={idx}
                      className="muted"
                      style={{ fontSize: 12, color: "var(--warn)" }}
                    >
                      • {w}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
};
