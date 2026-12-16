import React, { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { BarChart3, Copy, Plus, RefreshCw, Table2, X } from "lucide-react";
import {
  MultiPivotPayload,
  PivotFilterSpec,
  PivotMetricSpec,
} from "../types";

interface ResultPivotViewProps {
  resultId: string | null;
  columns: string[];
}

const SERIES_PALETTE = [
  "#38bdf8",
  "#22c55e",
  "#f59e0b",
  "#a78bfa",
  "#f43f5e",
  "#14b8a6",
  "#fb923c",
  "#e879f9",
  "#84cc16",
  "#60a5fa",
  "#fbbf24",
  "#34d399",
  "#c084fc",
  "#fb7185",
  "#2dd4bf",
];

function formatNum(n: number): string {
  if (!Number.isFinite(n)) return "0";
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (Math.abs(n) >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  if (Number.isInteger(n)) return n.toLocaleString();
  return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function truncateLabel(label: string, maxLen = 16): string {
  return label.length > maxLen ? `${label.slice(0, maxLen - 1)}…` : label;
}

export const ResultPivotView: React.FC<ResultPivotViewProps> = ({
  resultId,
  columns,
}) => {
  const [rowColumns, setRowColumns] = useState<string[]>(
    columns.length > 0 ? [columns[0]] : []
  );
  const [seriesColumns, setSeriesColumns] = useState<string[]>(
    columns.length > 1 ? [columns[1]] : []
  );
  const [metrics, setMetrics] = useState<PivotMetricSpec[]>([
    { aggregation: "count", value_column: null },
  ]);
  const [filters, setFilters] = useState<PivotFilterSpec[]>([]);

  const [chartStyle, setChartStyle] = useState<
    "grouped" | "stacked" | "line" | "table_only"
  >("grouped");
  const [sortBy, setSortBy] = useState<"total_desc" | "label_asc">(
    "total_desc"
  );
  const [maxRows, setMaxRows] = useState<number>(20);
  const [maxSeries, setMaxSeries] = useState<number>(8);

  const [data, setData] = useState<MultiPivotPayload | null>(null);
  const [hiddenSeries, setHiddenSeries] = useState<Set<string>>(new Set());
  const [hovered, setHovered] = useState<{
    rowIdx: number;
    seriesIdx: number;
  } | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [copyMsg, setCopyMsg] = useState<string | null>(null);

  // Sync selections when switching to a different CSV or join result
  useEffect(() => {
    if (columns.length === 0) return;
    setRowColumns((prev) => {
      const valid = prev.filter((c) => columns.includes(c));
      return valid.length > 0 ? valid : [columns[0]];
    });
    setSeriesColumns((prev) => prev.filter((c) => columns.includes(c)));
    setMetrics((prev) =>
      prev.map((m) =>
        m.aggregation !== "count" &&
        (!m.value_column || !columns.includes(m.value_column))
          ? { ...m, value_column: columns[columns.length - 1] }
          : m
      )
    );
    setFilters((prev) => prev.filter((f) => columns.includes(f.column)));
  }, [columns]);

  const loadPivot = async (
    overrideRows?: string[],
    overrideSeries?: string[],
    overrideMetrics?: PivotMetricSpec[],
    overrideFilters?: PivotFilterSpec[]
  ) => {
    const rCols = overrideRows ?? rowColumns;
    const sCols = overrideSeries ?? seriesColumns;
    const mSpecs = overrideMetrics ?? metrics;
    const fSpecs = overrideFilters ?? filters;
    if (!resultId || rCols.length === 0) return;
    setLoading(true);
    setError(null);
    setHovered(null);
    try {
      const payload = await invoke<MultiPivotPayload>(
        "get_result_multi_pivot_data",
        {
          request: {
            result_id: resultId,
            row_columns: rCols,
            series_columns: sCols,
            metrics: mSpecs.map((m) => ({
              aggregation: m.aggregation,
              value_column:
                m.aggregation === "count"
                  ? null
                  : m.value_column || columns[columns.length - 1] || null,
            })),
            filters: fSpecs
              .filter((f) => f.column.trim() && f.value.trim())
              .map((f) => ({
                column: f.column,
                value: f.value.trim(),
                exact: f.exact,
              })),
            sort_by: sortBy,
            max_rows: maxRows,
            max_series: maxSeries,
          },
        }
      );
      setData(payload);
      setHiddenSeries(new Set());
    } catch (err) {
      setError(String(err));
      setData(null);
    } finally {
      setLoading(false);
    }
  };

  const metricsKey = JSON.stringify(metrics);
  const rowsKey = rowColumns.join("\0");
  const seriesKey = seriesColumns.join("\0");

  useEffect(() => {
    if (resultId && rowColumns.length > 0) {
      loadPivot();
    }
  }, [resultId, rowsKey, seriesKey, metricsKey, sortBy, maxRows, maxSeries]);

  const addRowColumn = (colName: string) => {
    if (!colName || rowColumns.includes(colName)) return;
    setRowColumns((prev) => [...prev, colName]);
    setSeriesColumns((prev) => prev.filter((c) => c !== colName));
  };

  const removeRowColumn = (colName: string) => {
    if (rowColumns.length <= 1) return;
    setRowColumns((prev) => prev.filter((c) => c !== colName));
  };

  const addSeriesColumn = (colName: string) => {
    if (!colName || seriesColumns.includes(colName) || rowColumns.includes(colName))
      return;
    setSeriesColumns((prev) => [...prev, colName]);
  };

  const removeSeriesColumn = (colName: string) => {
    setSeriesColumns((prev) => prev.filter((c) => c !== colName));
  };

  const addMetric = () => {
    setMetrics((prev) => [
      ...prev,
      {
        aggregation: "sum",
        value_column: columns[columns.length - 1] ?? null,
      },
    ]);
  };

  const updateMetric = (idx: number, patch: Partial<PivotMetricSpec>) => {
    setMetrics((prev) =>
      prev.map((m, i) => {
        if (i !== idx) return m;
        const next = { ...m, ...patch };
        if (next.aggregation === "count") {
          next.value_column = null;
        } else if (!next.value_column) {
          next.value_column = columns[columns.length - 1] ?? null;
        }
        return next;
      })
    );
  };

  const removeMetric = (idx: number) => {
    if (metrics.length <= 1) return;
    setMetrics((prev) => prev.filter((_, i) => i !== idx));
  };

  const addFilter = () => {
    if (columns.length === 0) return;
    setFilters((prev) => [
      ...prev,
      { column: columns[0], value: "", exact: false },
    ]);
  };

  const updateFilter = (idx: number, patch: Partial<PivotFilterSpec>) => {
    setFilters((prev) =>
      prev.map((f, i) => (i === idx ? { ...f, ...patch } : f))
    );
  };

  const removeFilter = (idx: number) => {
    const next = filters.filter((_, i) => i !== idx);
    setFilters(next);
    loadPivot(undefined, undefined, undefined, next);
  };

  const toggleSeries = (label: string) => {
    setHiddenSeries((prev) => {
      const next = new Set(prev);
      if (next.has(label)) {
        next.delete(label);
      } else if (data && next.size + 1 < data.series_labels.length) {
        next.add(label);
      }
      return next;
    });
  };

  const visibleSeriesIndices = useMemo(() => {
    if (!data) return [];
    return data.series_labels
      .map((lbl, idx) => ({ lbl, idx }))
      .filter((x) => !hiddenSeries.has(x.lbl))
      .map((x) => x.idx);
  }, [data, hiddenSeries]);

  const showRowTotalCol = Boolean(data && data.metric_labels.length === 1);

  const handleCopyPivotCsv = async () => {
    if (!data) return;
    const esc = (s: string) =>
      s.includes(",") || s.includes('"')
        ? `"${s.replace(/"/g, '""')}"`
        : s;
    const header = [
      ...data.row_columns.map(esc),
      ...visibleSeriesIndices.map((sIdx) => esc(data.series_labels[sIdx])),
      ...(showRowTotalCol ? ["Total"] : []),
    ].join(",");

    const lines = data.row_labels.map((_, rIdx) => {
      const rCells = (data.row_tuples[rIdx] ?? [data.row_labels[rIdx]]).map(esc);
      const vals = visibleSeriesIndices.map((sIdx) => data.matrix[rIdx][sIdx]);
      const rowTotal = vals.reduce((a, b) => a + b, 0);
      return [
        ...rCells,
        ...vals.map((v) => String(v)),
        ...(showRowTotalCol ? [String(rowTotal)] : []),
      ].join(",");
    });

    const colTotals = visibleSeriesIndices.map((sIdx) =>
      data.row_labels.reduce((sum, _, rIdx) => sum + data.matrix[rIdx][sIdx], 0)
    );
    const grand = colTotals.reduce((a, b) => a + b, 0);
    const grandLead = [
      "Grand Total",
      ...Array(Math.max(0, data.row_columns.length - 1)).fill(""),
    ];
    lines.push(
      [
        ...grandLead,
        ...colTotals.map(String),
        ...(showRowTotalCol ? [String(grand)] : []),
      ].join(",")
    );

    try {
      await navigator.clipboard.writeText([header, ...lines].join("\n"));
      setCopyMsg("Copied pivot table as CSV to clipboard.");
      setTimeout(() => setCopyMsg(null), 3000);
    } catch (err) {
      setError(`Copy failed: ${String(err)}`);
    }
  };

  if (!resultId || columns.length === 0) {
    return (
      <div className="muted" style={{ padding: 20, textAlign: "center" }}>
        Run a join pipeline or inspect a CSV to build a Pivot Chart &amp; Table
        here.
      </div>
    );
  }

  // Compute chart y-axis scale for visible series
  let yMax = 0;
  let yMin = 0;
  if (data && visibleSeriesIndices.length > 0) {
    if (chartStyle === "stacked") {
      for (let r = 0; r < data.row_labels.length; r++) {
        let posSum = 0;
        let negSum = 0;
        for (const s of visibleSeriesIndices) {
          const v = data.matrix[r][s] ?? 0;
          if (v >= 0) posSum += v;
          else negSum += v;
        }
        yMax = Math.max(yMax, posSum);
        yMin = Math.min(yMin, negSum);
      }
    } else {
      for (let r = 0; r < data.row_labels.length; r++) {
        for (const s of visibleSeriesIndices) {
          const v = data.matrix[r][s] ?? 0;
          yMax = Math.max(yMax, v);
          yMin = Math.min(yMin, v);
        }
      }
    }
  }
  if (yMax === yMin) {
    yMax = yMax === 0 ? 1 : yMax * 1.1;
  }
  const yRange = yMax - yMin || 1;

  const svgW = 900;
  const svgH = 350;
  const padL = 66;
  const padR = 24;
  const padT = 20;
  const padB = 78;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const yToPx = (v: number) => padT + plotH - ((v - yMin) / yRange) * plotH;
  const zeroY = yToPx(0);
  const gridTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => yMin + t * yRange);

  return (
    <div>
      {/* Excel-style Multi-Column Pivot Field Builder */}
      <div
        style={{
          padding: 12,
          marginBottom: 12,
          background: "var(--surface-alt)",
          border: "1px solid var(--border-subtle)",
          borderRadius: 8,
        }}
      >
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
            gap: 10,
            marginBottom: 10,
          }}
        >
          {/* 1. ROWS (Multi-column) */}
          <div
            style={{
              padding: 10,
              borderRadius: 6,
              border: "1px solid var(--border-subtle)",
              background: "rgba(15, 23, 42, 0.35)",
            }}
          >
            <div
              className="row-flex"
              style={{ justifyContent: "space-between", marginBottom: 6 }}
            >
              <span className="field-label" style={{ marginBottom: 0 }}>
                Rows (Group By) ({rowColumns.length})
              </span>
              <select
                className="select mono"
                style={{ width: 145, fontSize: 11, padding: "3px 6px" }}
                value=""
                onChange={(e) => addRowColumn(e.target.value)}
              >
                <option value="">+ Add Row Col</option>
                {columns
                  .filter((c) => !rowColumns.includes(c))
                  .map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
              </select>
            </div>
            <div className="row-flex" style={{ flexWrap: "wrap", gap: 6 }}>
              {rowColumns.map((rc, idx) => (
                <span
                  key={rc}
                  className="chip mono"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    fontSize: 11,
                    border: "1px solid var(--accent)",
                  }}
                >
                  <span className="muted" style={{ fontSize: 10 }}>
                    {idx + 1}.
                  </span>
                  {rc}
                  {rowColumns.length > 1 && (
                    <button
                      type="button"
                      onClick={() => removeRowColumn(rc)}
                      style={{
                        background: "none",
                        border: "none",
                        color: "var(--muted)",
                        cursor: "pointer",
                        padding: 0,
                        display: "inline-flex",
                      }}
                      title={`Remove ${rc}`}
                    >
                      <X size={12} />
                    </button>
                  )}
                </span>
              ))}
            </div>
          </div>

          {/* 2. COLUMNS / SERIES (Multi-column) */}
          <div
            style={{
              padding: 10,
              borderRadius: 6,
              border: "1px solid var(--border-subtle)",
              background: "rgba(15, 23, 42, 0.35)",
            }}
          >
            <div
              className="row-flex"
              style={{ justifyContent: "space-between", marginBottom: 6 }}
            >
              <span className="field-label" style={{ marginBottom: 0 }}>
                Columns / Series ({seriesColumns.length})
              </span>
              <select
                className="select mono"
                style={{ width: 150, fontSize: 11, padding: "3px 6px" }}
                value=""
                onChange={(e) => addSeriesColumn(e.target.value)}
              >
                <option value="">+ Add Series Col</option>
                {columns
                  .filter(
                    (c) => !seriesColumns.includes(c) && !rowColumns.includes(c)
                  )
                  .map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
              </select>
            </div>
            <div className="row-flex" style={{ flexWrap: "wrap", gap: 6 }}>
              {seriesColumns.length === 0 ? (
                <span className="muted" style={{ fontSize: 11 }}>
                  None (1D grouping — add a column to split across columns)
                </span>
              ) : (
                seriesColumns.map((sc, idx) => (
                  <span
                    key={sc}
                    className="chip mono"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      fontSize: 11,
                      border: "1px solid #a78bfa",
                    }}
                  >
                    <span className="muted" style={{ fontSize: 10 }}>
                      {idx + 1}.
                    </span>
                    {sc}
                    <button
                      type="button"
                      onClick={() => removeSeriesColumn(sc)}
                      style={{
                        background: "none",
                        border: "none",
                        color: "var(--muted)",
                        cursor: "pointer",
                        padding: 0,
                        display: "inline-flex",
                      }}
                      title={`Remove ${sc}`}
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))
              )}
            </div>
          </div>

          {/* 3. VALUES / METRICS (Multi-metric) */}
          <div
            style={{
              padding: 10,
              borderRadius: 6,
              border: "1px solid var(--border-subtle)",
              background: "rgba(15, 23, 42, 0.35)",
            }}
          >
            <div
              className="row-flex"
              style={{ justifyContent: "space-between", marginBottom: 6 }}
            >
              <span className="field-label" style={{ marginBottom: 0 }}>
                Values / Metrics ({metrics.length})
              </span>
              <button
                type="button"
                className="btn btn-sm"
                style={{ fontSize: 11, padding: "2px 8px" }}
                onClick={addMetric}
              >
                <Plus size={12} /> Add Metric
              </button>
            </div>
            <div className="stack" style={{ gap: 6 }}>
              {metrics.map((m, idx) => (
                <div key={idx} className="row-flex" style={{ gap: 6 }}>
                  <select
                    className="select"
                    style={{ width: 92, fontSize: 11, padding: "4px 6px" }}
                    value={m.aggregation}
                    onChange={(e) =>
                      updateMetric(idx, {
                        aggregation: e.target
                          .value as PivotMetricSpec["aggregation"],
                      })
                    }
                  >
                    <option value="count">Count</option>
                    <option value="sum">Sum</option>
                    <option value="mean">Mean</option>
                    <option value="min">Min</option>
                    <option value="max">Max</option>
                  </select>
                  {m.aggregation !== "count" && (
                    <select
                      className="select mono"
                      style={{ flex: 1, fontSize: 11, padding: "4px 6px" }}
                      value={m.value_column ?? ""}
                      onChange={(e) =>
                        updateMetric(idx, { value_column: e.target.value })
                      }
                    >
                      {columns.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  )}
                  {metrics.length > 1 && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ padding: "3px 6px" }}
                      onClick={() => removeMetric(idx)}
                      title="Remove metric"
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* 4. FILTERS (Multi-filter) */}
          <div
            style={{
              padding: 10,
              borderRadius: 6,
              border: "1px solid var(--border-subtle)",
              background: "rgba(15, 23, 42, 0.35)",
            }}
          >
            <div
              className="row-flex"
              style={{ justifyContent: "space-between", marginBottom: 6 }}
            >
              <span className="field-label" style={{ marginBottom: 0 }}>
                Filters ({filters.length})
              </span>
              <button
                type="button"
                className="btn btn-sm"
                style={{ fontSize: 11, padding: "2px 8px" }}
                onClick={addFilter}
              >
                <Plus size={12} /> Add Filter
              </button>
            </div>
            {filters.length === 0 ? (
              <span className="muted" style={{ fontSize: 11 }}>
                No filters active (all rows included)
              </span>
            ) : (
              <div className="stack" style={{ gap: 6 }}>
                {filters.map((f, idx) => (
                  <div key={idx} className="row-flex" style={{ gap: 5 }}>
                    <select
                      className="select mono"
                      style={{ width: 120, fontSize: 11, padding: "4px 6px" }}
                      value={f.column}
                      onChange={(e) =>
                        updateFilter(idx, { column: e.target.value })
                      }
                    >
                      {columns.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                    <select
                      className="select"
                      style={{ width: 78, fontSize: 11, padding: "4px 5px" }}
                      value={f.exact ? "exact" : "contains"}
                      onChange={(e) =>
                        updateFilter(idx, {
                          exact: e.target.value === "exact",
                        })
                      }
                    >
                      <option value="contains">contains</option>
                      <option value="exact">equals</option>
                    </select>
                    <input
                      className="input mono"
                      style={{ flex: 1, minWidth: 80, fontSize: 11, padding: "4px 6px" }}
                      value={f.value}
                      onChange={(e) =>
                        updateFilter(idx, { value: e.target.value })
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter") loadPivot();
                      }}
                      placeholder="value..."
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ padding: "3px 6px" }}
                      onClick={() => removeFilter(idx)}
                      title="Remove filter"
                    >
                      <X size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Display options + Apply + Copy CSV */}
        <div
          className="row-flex"
          style={{ justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}
        >
          <div className="row-flex" style={{ gap: 10, flexWrap: "wrap" }}>
            <label className="row-flex muted" style={{ fontSize: 12, gap: 4 }}>
              Chart:
              <select
                className="select"
                style={{ width: 135 }}
                value={chartStyle}
                onChange={(e) =>
                  setChartStyle(
                    e.target.value as
                      | "grouped"
                      | "stacked"
                      | "line"
                      | "table_only"
                  )
                }
              >
                <option value="grouped">Grouped Bar</option>
                <option value="stacked">Stacked Bar</option>
                <option value="line">Multi-Line</option>
                <option value="table_only">Pivot Table Only</option>
              </select>
            </label>

            <label className="row-flex muted" style={{ fontSize: 12, gap: 4 }}>
              Sort:
              <select
                className="select"
                style={{ width: 112 }}
                value={sortBy}
                onChange={(e) =>
                  setSortBy(e.target.value as "total_desc" | "label_asc")
                }
              >
                <option value="total_desc">Value ↓</option>
                <option value="label_asc">Label A–Z</option>
              </select>
            </label>

            <label className="row-flex muted" style={{ fontSize: 12, gap: 4 }}>
              Max Rows:
              <select
                className="select"
                style={{ width: 72 }}
                value={maxRows}
                onChange={(e) => setMaxRows(Number(e.target.value))}
              >
                <option value={10}>10</option>
                <option value={20}>20</option>
                <option value={30}>30</option>
                <option value={50}>50</option>
                <option value={100}>100</option>
              </select>
            </label>

            {seriesColumns.length > 0 && (
              <label className="row-flex muted" style={{ fontSize: 12, gap: 4 }}>
                Max Series:
                <select
                  className="select"
                  style={{ width: 66 }}
                  value={maxSeries}
                  onChange={(e) => setMaxSeries(Number(e.target.value))}
                >
                  <option value={5}>5</option>
                  <option value={8}>8</option>
                  <option value={12}>12</option>
                  <option value={15}>15</option>
                  <option value={20}>20</option>
                </select>
              </label>
            )}
          </div>

          <div className="row-flex" style={{ gap: 6 }}>
            <button
              className="btn btn-sm btn-primary"
              onClick={() => loadPivot()}
              disabled={loading}
            >
              <RefreshCw size={13} />{" "}
              {loading ? "Computing..." : "Update Pivot"}
            </button>
            <button
              className="btn btn-sm"
              disabled={!data}
              onClick={handleCopyPivotCsv}
            >
              <Copy size={13} /> Copy Pivot CSV
            </button>
          </div>
        </div>
      </div>

      {error && <div className="alert alert-err">{error}</div>}
      {copyMsg && <div className="alert alert-ok">{copyMsg}</div>}

      {data && data.row_labels.length === 0 && (
        <div className="muted" style={{ padding: 16, textAlign: "center" }}>
          No rows matched the current pivot / filter settings.
        </div>
      )}

      {data && data.row_labels.length > 0 && (
        <>
          {/* Interactive Legend */}
          <div
            className="row-flex"
            style={{
              justifyContent: "space-between",
              marginBottom: 10,
              fontSize: 12,
            }}
          >
            <div className="chip-list" style={{ marginTop: 0 }}>
              {data.series_labels.map((sLbl, sIdx) => {
                const color = SERIES_PALETTE[sIdx % SERIES_PALETTE.length];
                const isHidden = hiddenSeries.has(sLbl);
                return (
                  <button
                    key={sLbl}
                    type="button"
                    className="chip"
                    onClick={() => toggleSeries(sLbl)}
                    style={{
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      border: `1px solid ${isHidden ? "var(--border)" : color}`,
                      opacity: isHidden ? 0.4 : 1,
                      color: "var(--text)",
                    }}
                    title="Click to show/hide this series"
                  >
                    <span
                      style={{
                        width: 9,
                        height: 9,
                        borderRadius: 2,
                        background: color,
                        display: "inline-block",
                      }}
                    />
                    {sLbl}
                  </button>
                );
              })}
            </div>
            <div className="muted" style={{ fontSize: 11 }}>
              {data.rows_after_filter.toLocaleString()} source rows · Showing{" "}
              {data.row_labels.length}/{data.total_rows_matched} groups
              {data.series_columns.length > 0
                ? ` × ${data.series_labels.length} cols`
                : ""}
            </div>
          </div>

          {/* Pivot Chart SVG */}
          {chartStyle !== "table_only" && (
            <div
              style={{
                background: "var(--bg)",
                border: "1px solid var(--border)",
                borderRadius: 8,
                padding: 12,
                marginBottom: 14,
              }}
            >
              <div
                className="row-flex"
                style={{
                  justifyContent: "space-between",
                  marginBottom: 6,
                  fontSize: 12,
                }}
              >
                <div className="row-flex muted">
                  <BarChart3 size={14} color="#38bdf8" />
                  <span>
                    {data.metric_labels.join(", ")} by{" "}
                    {data.row_columns.join(" + ")}
                    {data.series_columns.length > 0
                      ? ` × ${data.series_columns.join(" + ")}`
                      : ""}
                  </span>
                </div>
                <div
                  className="mono"
                  style={{ color: "var(--accent)", minHeight: 18 }}
                >
                  {hovered
                    ? `${data.row_labels[hovered.rowIdx]} · ${data.series_labels[hovered.seriesIdx]}: ${formatNum(data.matrix[hovered.rowIdx][hovered.seriesIdx])} (Row total: ${formatNum(data.row_totals[hovered.rowIdx])})`
                    : "Hover over bars/points for exact values"}
                </div>
              </div>

              <svg
                viewBox={`0 0 ${svgW} ${svgH}`}
                style={{ width: "100%", height: "auto", display: "block" }}
              >
                {gridTicks.map((tick, i) => {
                  const y = yToPx(tick);
                  return (
                    <g key={i}>
                      <line
                        x1={padL}
                        x2={svgW - padR}
                        y1={y}
                        y2={y}
                        stroke="#273549"
                        strokeDasharray="3 3"
                      />
                      <text
                        x={padL - 8}
                        y={y + 4}
                        textAnchor="end"
                        fill="#94a3b8"
                        fontSize="11"
                        fontFamily="var(--font-mono)"
                      >
                        {formatNum(tick)}
                      </text>
                    </g>
                  );
                })}

                <line
                  x1={padL}
                  x2={padL}
                  y1={padT}
                  y2={padT + plotH}
                  stroke="#475569"
                />
                <line
                  x1={padL}
                  x2={svgW - padR}
                  y1={zeroY}
                  y2={zeroY}
                  stroke="#475569"
                />

                {/* Grouped Bar Chart */}
                {chartStyle === "grouped" &&
                  data.row_labels.map((rLbl, rIdx) => {
                    const groupW = plotW / data.row_labels.length;
                    const innerW = groupW * 0.78;
                    const barW = Math.max(
                      2,
                      innerW / Math.max(visibleSeriesIndices.length, 1)
                    );
                    const startX = padL + rIdx * groupW + (groupW - innerW) / 2;

                    return (
                      <g key={rIdx}>
                        {visibleSeriesIndices.map((sIdx, visPos) => {
                          const val = data.matrix[rIdx][sIdx] ?? 0;
                          const valY = yToPx(val);
                          const barY = Math.min(valY, zeroY);
                          const barH = Math.max(1, Math.abs(zeroY - valY));
                          const x = startX + visPos * barW;
                          const color =
                            SERIES_PALETTE[sIdx % SERIES_PALETTE.length];
                          const isHov =
                            hovered?.rowIdx === rIdx &&
                            hovered?.seriesIdx === sIdx;

                          return (
                            <rect
                              key={sIdx}
                              x={x}
                              y={barY}
                              width={Math.max(2, barW - 1)}
                              height={barH}
                              rx={2}
                              fill={color}
                              opacity={hovered === null || isHov ? 0.92 : 0.45}
                              style={{ cursor: "pointer" }}
                              onMouseEnter={() =>
                                setHovered({ rowIdx: rIdx, seriesIdx: sIdx })
                              }
                              onMouseLeave={() => setHovered(null)}
                            />
                          );
                        })}
                        <text
                          x={padL + rIdx * groupW + groupW / 2}
                          y={padT + plotH + 14}
                          textAnchor="end"
                          transform={`rotate(-35 ${padL + rIdx * groupW + groupW / 2} ${padT + plotH + 14})`}
                          fill="#94a3b8"
                          fontSize="10"
                          fontFamily="var(--font-mono)"
                        >
                          {truncateLabel(rLbl)}
                        </text>
                      </g>
                    );
                  })}

                {/* Stacked Bar Chart */}
                {chartStyle === "stacked" &&
                  data.row_labels.map((rLbl, rIdx) => {
                    const groupW = plotW / data.row_labels.length;
                    const barW = Math.max(4, groupW * 0.68);
                    const x = padL + rIdx * groupW + (groupW - barW) / 2;
                    let posAcc = 0;
                    let negAcc = 0;

                    return (
                      <g key={rIdx}>
                        {visibleSeriesIndices.map((sIdx) => {
                          const val = data.matrix[rIdx][sIdx] ?? 0;
                          const base = val >= 0 ? posAcc : negAcc;
                          const top = base + val;
                          if (val >= 0) posAcc = top;
                          else negAcc = top;

                          const y1 = yToPx(top);
                          const y2 = yToPx(base);
                          const barY = Math.min(y1, y2);
                          const barH = Math.max(0, Math.abs(y2 - y1));
                          if (barH <= 0) return null;

                          const color =
                            SERIES_PALETTE[sIdx % SERIES_PALETTE.length];
                          const isHov =
                            hovered?.rowIdx === rIdx &&
                            hovered?.seriesIdx === sIdx;

                          return (
                            <rect
                              key={sIdx}
                              x={x}
                              y={barY}
                              width={barW}
                              height={barH}
                              fill={color}
                              opacity={hovered === null || isHov ? 0.92 : 0.45}
                              style={{ cursor: "pointer" }}
                              onMouseEnter={() =>
                                setHovered({ rowIdx: rIdx, seriesIdx: sIdx })
                              }
                              onMouseLeave={() => setHovered(null)}
                            />
                          );
                        })}
                        <text
                          x={x + barW / 2}
                          y={padT + plotH + 14}
                          textAnchor="end"
                          transform={`rotate(-35 ${x + barW / 2} ${padT + plotH + 14})`}
                          fill="#94a3b8"
                          fontSize="10"
                          fontFamily="var(--font-mono)"
                        >
                          {truncateLabel(rLbl)}
                        </text>
                      </g>
                    );
                  })}

                {/* Multi-Line Chart */}
                {chartStyle === "line" && (
                  <>
                    {visibleSeriesIndices.map((sIdx) => {
                      const color =
                        SERIES_PALETTE[sIdx % SERIES_PALETTE.length];
                      const pts = data.row_labels
                        .map((_, rIdx) => {
                          const cx =
                            data.row_labels.length === 1
                              ? padL + plotW / 2
                              : padL +
                                (rIdx / (data.row_labels.length - 1)) * plotW;
                          const cy = yToPx(data.matrix[rIdx][sIdx] ?? 0);
                          return `${cx},${cy}`;
                        })
                        .join(" ");

                      return (
                        <g key={sIdx}>
                          <polyline
                            fill="none"
                            stroke={color}
                            strokeWidth="2.2"
                            points={pts}
                          />
                          {data.row_labels.map((_, rIdx) => {
                            const cx =
                              data.row_labels.length === 1
                                ? padL + plotW / 2
                                : padL +
                                  (rIdx / (data.row_labels.length - 1)) * plotW;
                            const cy = yToPx(data.matrix[rIdx][sIdx] ?? 0);
                            const isHov =
                              hovered?.rowIdx === rIdx &&
                              hovered?.seriesIdx === sIdx;
                            return (
                              <circle
                                key={rIdx}
                                cx={cx}
                                cy={cy}
                                r={isHov ? 6 : 3.5}
                                fill={isHov ? "#f8fafc" : color}
                                stroke={color}
                                strokeWidth="1.5"
                                style={{ cursor: "pointer" }}
                                onMouseEnter={() =>
                                  setHovered({ rowIdx: rIdx, seriesIdx: sIdx })
                                }
                                onMouseLeave={() => setHovered(null)}
                              />
                            );
                          })}
                        </g>
                      );
                    })}
                    {data.row_labels.map((rLbl, rIdx) => {
                      const cx =
                        data.row_labels.length === 1
                          ? padL + plotW / 2
                          : padL +
                            (rIdx / (data.row_labels.length - 1)) * plotW;
                      const showLabel =
                        data.row_labels.length <= 18 ||
                        rIdx % Math.ceil(data.row_labels.length / 12) === 0 ||
                        rIdx === data.row_labels.length - 1;
                      if (!showLabel) return null;
                      return (
                        <text
                          key={rIdx}
                          x={cx}
                          y={padT + plotH + 14}
                          textAnchor="end"
                          transform={`rotate(-35 ${cx} ${padT + plotH + 14})`}
                          fill="#94a3b8"
                          fontSize="10"
                          fontFamily="var(--font-mono)"
                        >
                          {truncateLabel(rLbl)}
                        </text>
                      );
                    })}
                  </>
                )}
              </svg>
            </div>
          )}

          {/* Synchronized Multi-Column Pivot Table */}
          <div className="vtable-wrap">
            <div
              className="row-flex"
              style={{
                padding: "8px 12px",
                background: "var(--surface-alt)",
                borderBottom: "1px solid var(--border)",
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              <Table2 size={14} color="#38bdf8" />
              Pivot Table ({data.row_columns.join(" + ")}
              {data.series_columns.length > 0
                ? ` × ${data.series_columns.join(" + ")}`
                : ""}
              ) — {data.metric_labels.join(", ")}
            </div>
            <div style={{ overflowX: "auto", maxHeight: 360, overflowY: "auto" }}>
              <table
                style={{
                  width: "100%",
                  borderCollapse: "collapse",
                  fontFamily: "var(--font-mono)",
                  fontSize: 12,
                }}
              >
                <thead>
                  <tr
                    style={{
                      background: "var(--surface-alt)",
                      borderBottom: "1px solid var(--border)",
                      position: "sticky",
                      top: 0,
                    }}
                  >
                    {data.row_columns.map((rc) => (
                      <th
                        key={rc}
                        style={{
                          textAlign: "left",
                          padding: "7px 10px",
                          borderRight: "1px solid var(--border-subtle)",
                        }}
                      >
                        {rc}
                      </th>
                    ))}
                    {visibleSeriesIndices.map((sIdx) => (
                      <th
                        key={sIdx}
                        style={{
                          textAlign: "right",
                          padding: "7px 10px",
                          borderRight: "1px solid var(--border-subtle)",
                        }}
                      >
                        {data.series_labels[sIdx]}
                      </th>
                    ))}
                    {showRowTotalCol && (
                      <th style={{ textAlign: "right", padding: "7px 10px" }}>
                        Total
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {data.row_labels.map((rLbl, rIdx) => {
                    const rTuple = data.row_tuples[rIdx] ?? [rLbl];
                    const visRowTotal = visibleSeriesIndices.reduce(
                      (sum, sIdx) => sum + (data.matrix[rIdx][sIdx] ?? 0),
                      0
                    );
                    return (
                      <tr
                        key={rLbl}
                        style={{
                          borderBottom: "1px solid var(--border-subtle)",
                          background:
                            rIdx % 2 === 1
                              ? "rgba(30, 41, 59, 0.35)"
                              : undefined,
                        }}
                      >
                        {rTuple.map((cellVal, cIdx) => (
                          <td
                            key={cIdx}
                            style={{
                              padding: "6px 10px",
                              borderRight: "1px solid var(--border-subtle)",
                              fontWeight: cIdx === 0 ? 600 : 400,
                            }}
                          >
                            {cellVal}
                          </td>
                        ))}
                        {visibleSeriesIndices.map((sIdx) => (
                          <td
                            key={sIdx}
                            style={{
                              textAlign: "right",
                              padding: "6px 10px",
                              borderRight: "1px solid var(--border-subtle)",
                            }}
                          >
                            {formatNum(data.matrix[rIdx][sIdx] ?? 0)}
                          </td>
                        ))}
                        {showRowTotalCol && (
                          <td
                            style={{
                              textAlign: "right",
                              padding: "6px 10px",
                              fontWeight: 700,
                              color: "var(--accent)",
                            }}
                          >
                            {formatNum(visRowTotal)}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr
                    style={{
                      background: "var(--surface-alt)",
                      borderTop: "1px solid var(--border)",
                      fontWeight: 700,
                    }}
                  >
                    <td
                      colSpan={data.row_columns.length}
                      style={{
                        padding: "7px 10px",
                        borderRight: "1px solid var(--border-subtle)",
                      }}
                    >
                      Grand Total
                    </td>
                    {visibleSeriesIndices.map((sIdx) => {
                      const colSum = data.row_labels.reduce(
                        (sum, _, rIdx) => sum + (data.matrix[rIdx][sIdx] ?? 0),
                        0
                      );
                      return (
                        <td
                          key={sIdx}
                          style={{
                            textAlign: "right",
                            padding: "7px 10px",
                            borderRight: "1px solid var(--border-subtle)",
                          }}
                        >
                          {formatNum(colSum)}
                        </td>
                      );
                    })}
                    {showRowTotalCol && (
                      <td
                        style={{
                          textAlign: "right",
                          padding: "7px 10px",
                          color: "var(--accent)",
                        }}
                      >
                        {formatNum(
                          visibleSeriesIndices.reduce(
                            (grand, sIdx) =>
                              grand +
                              data.row_labels.reduce(
                                (sum, _, rIdx) =>
                                  sum + (data.matrix[rIdx][sIdx] ?? 0),
                                0
                              ),
                            0
                          )
                        )}
                      </td>
                    )}
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
