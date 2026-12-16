import React, { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import {
  BarChart3,
  CheckCircle2,
  Download,
  Layers,
  Play,
  Table2,
} from "lucide-react";
import { ResultPivotView } from "../components/ResultPivotView";
import { VirtualPreviewTable } from "../components/VirtualPreviewTable";
import {
  PipelineRunSummary,
  PreviewPage,
  SessionContext,
  WorkspaceConfigPayload,
} from "../types";

interface JoinRunnerProps {
  workspace: WorkspaceConfigPayload | null;
  session: SessionContext;
  onOpenPrompt: () => void;
}

export const JoinRunner: React.FC<JoinRunnerProps> = ({
  workspace,
  session,
  onOpenPrompt,
}) => {
  const rules = workspace?.join_rules ?? [];
  const [selectedRuleNames, setSelectedRuleNames] = useState<string[]>([]);
  const [useParquetCache, setUseParquetCache] = useState<boolean>(true);
  const [running, setRunning] = useState(false);
  const [summary, setSummary] = useState<PipelineRunSummary | null>(null);
  const [activeResultId, setActiveResultId] = useState<string | null>(null);
  const [previewPage, setPreviewPage] = useState<PreviewPage | null>(null);
  const [pageLoading, setPageLoading] = useState(false);
  const [pageLimit, setPageLimit] = useState<number>(100);
  const [viewMode, setViewMode] = useState<"table" | "chart">("table");
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  useEffect(() => {
    setSelectedRuleNames(rules.map((r) => r.name));
  }, [workspace]);

  const toggleRule = (name: string) => {
    setSelectedRuleNames((prev) =>
      prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name]
    );
  };

  const fetchPage = async (
    resultId: string,
    offset: number,
    limit: number
  ) => {
    setPageLoading(true);
    try {
      const page = await invoke<PreviewPage>("get_result_page", {
        resultId,
        offset,
        limit,
      });
      setPreviewPage(page);
    } catch (err) {
      setError(`Failed loading preview page: ${String(err)}`);
    } finally {
      setPageLoading(false);
    }
  };

  const handleRunPipeline = async () => {
    if (!session.active_file_set) {
      onOpenPrompt();
      return;
    }
    setRunning(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await invoke<PipelineRunSummary>("execute_join_pipeline", {
        configDir: workspace?.config_dir ?? null,
        activeFileSet: session.active_file_set,
        folderPath: session.folder_path ?? null,
        slotFileMap: session.slot_files,
        ruleNames: selectedRuleNames,
        useParquetCache,
      });
      setSummary(res);
      if (res.final_result_id) {
        setActiveResultId(res.final_result_id);
        await fetchPage(res.final_result_id, 0, pageLimit);
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setRunning(false);
    }
  };

  const handleExport = async (format: "parquet" | "csv") => {
    if (!activeResultId) return;
    setError(null);
    setStatusMsg(null);
    try {
      const destination = await save({
        title: `Export Result as .${format}`,
        defaultPath: `${activeResultId}.${format}`,
        filters: [
          {
            name: format === "parquet" ? "Parquet" : "CSV",
            extensions: [format],
          },
        ],
      });
      if (!destination) return;

      const savedPath = await invoke<string>("export_result", {
        resultId: activeResultId,
        destinationPath: destination,
        format,
      });
      setStatusMsg(`Exported result to ${savedPath}`);
    } catch (err) {
      setError(`Export failed: ${String(err)}`);
    }
  };

  return (
    <div>
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <Layers size={16} color="#38bdf8" />
              Configured Join Rules ({rules.length})
            </h2>
            <div className="muted" style={{ fontSize: 12 }}>
              Upstream <code>save_as</code> dependencies are resolved
              automatically when executing chained steps.
            </div>
          </div>

          <div className="row-flex">
            <label
              className="row-flex"
              style={{ fontSize: 13, cursor: "pointer" }}
            >
              <input
                type="checkbox"
                checked={useParquetCache}
                onChange={(e) => setUseParquetCache(e.target.checked)}
              />
              Use local .parquet cache
            </label>

            <button
              className="btn btn-primary"
              onClick={handleRunPipeline}
              disabled={running || selectedRuleNames.length === 0}
            >
              <Play size={15} />
              {running ? "Executing Pipeline..." : "Run Selected Join Steps"}
            </button>
          </div>
        </div>

        {rules.length === 0 ? (
          <div className="muted">
            No join rules found in <code>config/join_rules.json</code>.
          </div>
        ) : (
          rules.map((rule, idx) => {
            const leftLabel = rule.left.from_output
              ? `output:${rule.left.from_output}`
              : `${rule.left.file_set}.${rule.left.slot}`;
            const rightLabel = rule.right.from_output
              ? `output:${rule.right.from_output}`
              : `${rule.right.file_set}.${rule.right.slot}`;

            return (
              <div
                key={rule.name}
                className="report-card"
                style={{ display: "flex", gap: 12, alignItems: "flex-start" }}
              >
                <input
                  type="checkbox"
                  style={{ marginTop: 4 }}
                  checked={selectedRuleNames.includes(rule.name)}
                  onChange={() => toggleRule(rule.name)}
                />
                <div style={{ flex: 1 }}>
                  <div className="row-flex" style={{ justifyContent: "space-between" }}>
                    <div>
                      <span className="mono" style={{ fontWeight: 700 }}>
                        {idx + 1}. {rule.name}
                      </span>{" "}
                      <span className="badge badge-ok">{rule.join_type.toUpperCase()}</span>
                      {rule.save_as && (
                        <span className="chip" style={{ marginLeft: 8 }}>
                          save_as: {rule.save_as}
                        </span>
                      )}
                    </div>
                  </div>
                  {rule.description && (
                    <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                      {rule.description}
                    </div>
                  )}
                  <div className="mono muted" style={{ fontSize: 12, marginTop: 4 }}>
                    {leftLabel} ⋈ {rightLabel} ON{" "}
                    {rule.keys.map((k) => `${k.left}=${k.right}`).join(" AND ")}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {error && <div className="alert alert-err">{error}</div>}
      {statusMsg && <div className="alert alert-ok">{statusMsg}</div>}

      {summary && (
        <div className="card">
          <div className="card-header">
            <div className="row-flex">
              <h2 className="card-title">Step Execution Status</h2>
              <div className="row-flex" style={{ gap: 4 }}>
                <button
                  className={`btn btn-sm ${viewMode === "table" ? "btn-primary" : ""}`}
                  onClick={() => setViewMode("table")}
                >
                  <Table2 size={13} /> Table Preview
                </button>
                <button
                  className={`btn btn-sm ${viewMode === "chart" ? "btn-primary" : ""}`}
                  onClick={() => setViewMode("chart")}
                >
                  <BarChart3 size={13} /> Pivot Chart &amp; Table
                </button>
              </div>
            </div>
            <div className="row-flex">
              <button
                className="btn btn-sm"
                disabled={!activeResultId}
                onClick={() => handleExport("parquet")}
              >
                <Download size={14} />
                Export .parquet
              </button>
              <button
                className="btn btn-sm"
                disabled={!activeResultId}
                onClick={() => handleExport("csv")}
              >
                <Download size={14} />
                Export .csv
              </button>
            </div>
          </div>

          <div className="row-flex" style={{ marginBottom: 14 }}>
            {summary.steps.map((step) => {
              const isSelected = step.result_id === activeResultId;
              return (
                <button
                  key={step.result_id}
                  className={`btn btn-sm ${isSelected ? "btn-primary" : ""}`}
                  onClick={() => {
                    setActiveResultId(step.result_id);
                    fetchPage(step.result_id, 0, pageLimit);
                  }}
                >
                  <CheckCircle2 size={13} />
                  {step.save_as ?? step.rule_name} ({step.row_count.toLocaleString()} rows,{" "}
                  {step.duration_ms}ms)
                </button>
              );
            })}
          </div>

          {viewMode === "table" ? (
            <VirtualPreviewTable
              page={previewPage}
              loading={pageLoading}
              onPageChange={(nextOffset) => {
                if (activeResultId) {
                  fetchPage(activeResultId, nextOffset, pageLimit);
                }
              }}
              onLimitChange={(nextLimit) => {
                setPageLimit(nextLimit);
                if (activeResultId) {
                  fetchPage(activeResultId, 0, nextLimit);
                }
              }}
            />
          ) : (
            <ResultPivotView
              resultId={activeResultId}
              columns={
                summary.steps.find((s) => s.result_id === activeResultId)
                  ?.columns ?? summary.final_columns
              }
            />
          )}
        </div>
      )}
    </div>
  );
};
