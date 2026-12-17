import React, { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  BarChart3,
  ChevronLeft,
  ChevronRight,
  Copy,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Table2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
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

  // Graph parameter & interactive zoom state
  const [showChartParams, setShowChartParams] = useState<boolean>(false);
  const [yMinInput, setYMinInput] = useState<string>("");
  const [yMaxInput, setYMaxInput] = useState<string>("");
  const [targetLineInput, setTargetLineInput] = useState<string>("");
  const [chartHeight, setChartHeight] = useState<number>(350);
  const [showValueLabels, setShowValueLabels] = useState<boolean>(false);
  const [fullXLabels, setFullXLabels] = useState<boolean>(false);
  const [zoomRange, setZoomRange] = useState<[number, number] | null>(null);
  const [dragSelection, setDragSelection] = useState<{
    startX: number;
    currentX: number;
  } | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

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
      setZoomRange(null);
      setDragSelection(null);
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

  // Compute zoomed X-axis slice
  const totalChartRows = data?.row_labels.length ?? 0;
  const clampedStart =
    zoomRange && totalChartRows > 0
      ? Math.max(0, Math.min(zoomRange[0], totalChartRows - 1))
      : 0;
  const clampedEnd =
    zoomRange && totalChartRows > 0
      ? Math.max(clampedStart, Math.min(zoomRange[1], totalChartRows - 1))
      : Math.max(0, totalChartRows - 1);
  const visibleRowIndices: number[] = [];
  if (totalChartRows > 0) {
    for (let r = clampedStart; r <= clampedEnd; r++) {
      visibleRowIndices.push(r);
    }
  }
  const isZoomed =
    totalChartRows > 0 &&
    (clampedStart > 0 || clampedEnd < totalChartRows - 1);

  const handleZoomIn = () => {
    if (totalChartRows <= 2) return;
    const span = clampedEnd - clampedStart + 1;
    if (span <= 2) return;
    const shrink = Math.max(1, Math.floor(span * 0.25));
    const nextStart = Math.min(clampedEnd - 1, clampedStart + Math.floor(shrink / 2));
    const nextEnd = Math.max(nextStart + 1, clampedEnd - Math.ceil(shrink / 2));
    setZoomRange([nextStart, nextEnd]);
  };

  const handleZoomOut = () => {
    if (!isZoomed || totalChartRows === 0) return;
    const span = clampedEnd - clampedStart + 1;
    const expand = Math.max(2, Math.ceil(span * 0.5));
    const nextStart = Math.max(0, clampedStart - Math.floor(expand / 2));
    const nextEnd = Math.min(totalChartRows - 1, clampedEnd + Math.ceil(expand / 2));
    if (nextStart === 0 && nextEnd === totalChartRows - 1) {
      setZoomRange(null);
    } else {
      setZoomRange([nextStart, nextEnd]);
    }
  };

  const handlePan = (direction: -1 | 1) => {
    if (!isZoomed || totalChartRows === 0) return;
    const span = clampedEnd - clampedStart + 1;
    const step = Math.max(1, Math.floor(span * 0.35)) * direction;
    let nextStart = clampedStart + step;
    let nextEnd = clampedEnd + step;
    if (nextStart < 0) {
      nextEnd += -nextStart;
      nextStart = 0;
    }
    if (nextEnd >= totalChartRows) {
      const over = nextEnd - (totalChartRows - 1);
      nextStart = Math.max(0, nextStart - over);
      nextEnd = totalChartRows - 1;
    }
    setZoomRange([nextStart, nextEnd]);
  };

  // Compute chart y-axis scale for visible series & zoomed slice
  let autoYMax = 0;
  let autoYMin = 0;
  if (data && visibleSeriesIndices.length > 0 && visibleRowIndices.length > 0) {
    if (chartStyle === "stacked") {
      for (const r of visibleRowIndices) {
        let posSum = 0;
        let negSum = 0;
        for (const s of visibleSeriesIndices) {
          const v = data.matrix[r][s] ?? 0;
          if (v >= 0) posSum += v;
          else negSum += v;
        }
        autoYMax = Math.max(autoYMax, posSum);
        autoYMin = Math.min(autoYMin, negSum);
      }
    } else {
      for (const r of visibleRowIndices) {
        for (const s of visibleSeriesIndices) {
          const v = data.matrix[r][s] ?? 0;
          autoYMax = Math.max(autoYMax, v);
          autoYMin = Math.min(autoYMin, v);
        }
      }
    }
  }

  const parsedYMin =
    yMinInput.trim() !== "" && Number.isFinite(Number(yMinInput))
      ? Number(yMinInput)
      : null;
  const parsedYMax =
    yMaxInput.trim() !== "" && Number.isFinite(Number(yMaxInput))
      ? Number(yMaxInput)
      : null;
  const parsedTarget =
    targetLineInput.trim() !== "" && Number.isFinite(Number(targetLineInput))
      ? Number(targetLineInput)
      : null;

  let yMin = parsedYMin ?? autoYMin;
  let yMax = parsedYMax ?? autoYMax;
  if (parsedTarget !== null && parsedYMax === null && parsedTarget > yMax) {
    yMax = parsedTarget * 1.05;
  }
  if (parsedTarget !== null && parsedYMin === null && parsedTarget < yMin) {
    yMin = parsedTarget;
  }
  if (yMax <= yMin) {
    yMax = yMin === 0 ? 1 : yMin + Math.abs(yMin) * 0.1 + 1;
  }
  const yRange = yMax - yMin || 1;

  const svgW = 900;
  const padL = 68;
  const padR = 24;
  const padT = showValueLabels ? 28 : 20;
  const padB = fullXLabels ? 118 : 78;
  const svgH = chartHeight + (fullXLabels ? 40 : 0);
  const plotW = svgW - padL - padR;
  const plotH = Math.max(120, svgH - padT - padB);
  const yToPx = (v: number) => padT + plotH - ((v - yMin) / yRange) * plotH;
  const baselineVal = Math.max(yMin, Math.min(0, yMax));
  const zeroY = yToPx(baselineVal);
  const gridTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => yMin + t * yRange);
  const labelMaxLen = fullXLabels ? 36 : 16;
  const labelAngle = fullXLabels ? -45 : -35;

  const clientXToSvgX = (clientX: number): number | null => {
    const svg = svgRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const x = ((clientX - rect.left) / rect.width) * svgW;
    return Math.max(padL, Math.min(padL + plotW, x));
  };

  const handleSvgMouseDown = (e: React.MouseEvent<SVGSVGElement>) => {
    if (e.button !== 0 || visibleRowIndices.length <= 1) return;
    const x = clientXToSvgX(e.clientX);
    if (x === null) return;
    setDragSelection({ startX: x, currentX: x });
  };

  const handleSvgMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!dragSelection) return;
    const x = clientXToSvgX(e.clientX);
    if (x === null) return;
    setDragSelection((prev) => (prev ? { ...prev, currentX: x } : null));
  };

  const finishDragZoom = () => {
    if (!dragSelection) return;
    const x0 = Math.min(dragSelection.startX, dragSelection.currentX);
    const x1 = Math.max(dragSelection.startX, dragSelection.currentX);
    setDragSelection(null);
    if (x1 - x0 < 12 || visibleRowIndices.length <= 1) return;

    const count = visibleRowIndices.length;
    const frac0 = (x0 - padL) / plotW;
    const frac1 = (x1 - padL) / plotW;
    const localStart = Math.max(0, Math.min(count - 1, Math.floor(frac0 * count)));
    const localEnd = Math.max(
      localStart,
      Math.min(count - 1, Math.ceil(frac1 * count) - 1)
    );
    const absStart = visibleRowIndices[localStart];
    const absEnd = visibleRowIndices[Math.max(localStart, localEnd)];
    if (absEnd >= absStart) {
      setZoomRange([absStart, absEnd]);
    }
  };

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
                  flexWrap: "wrap",
                  gap: 8,
                }}
              >
                <div className="row-flex muted" style={{ gap: 8, flexWrap: "wrap" }}>
                  <BarChart3 size={14} color="#38bdf8" />
                  <span>
                    {data.metric_labels.join(", ")} by{" "}
                    {data.row_columns.join(" + ")}
                    {data.series_columns.length > 0
                      ? ` × ${data.series_columns.join(" + ")}`
                      : ""}
                  </span>
                  {isZoomed && (
                    <span
                      className="chip mono"
                      style={{
                        fontSize: 10,
                        padding: "1px 6px",
                        borderColor: "var(--accent)",
                        color: "#38bdf8",
                      }}
                    >
                      Zoom: #{clampedStart + 1}–#{clampedEnd + 1} of{" "}
                      {totalChartRows}
                    </span>
                  )}
                </div>

                <div className="row-flex" style={{ gap: 5, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ padding: "3px 6px" }}
                    disabled={totalChartRows <= 2 || visibleRowIndices.length <= 2}
                    onClick={handleZoomIn}
                    title="Zoom in on X-axis (or drag directly across the graph)"
                  >
                    <ZoomIn size={13} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ padding: "3px 6px" }}
                    disabled={!isZoomed}
                    onClick={handleZoomOut}
                    title="Zoom out"
                  >
                    <ZoomOut size={13} />
                  </button>
                  {isZoomed && (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ padding: "3px 6px" }}
                        disabled={clampedStart <= 0}
                        onClick={() => handlePan(-1)}
                        title="Pan left"
                      >
                        <ChevronLeft size={13} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ padding: "3px 6px" }}
                        disabled={clampedEnd >= totalChartRows - 1}
                        onClick={() => handlePan(1)}
                        title="Pan right"
                      >
                        <ChevronRight size={13} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ padding: "3px 7px", fontSize: 11 }}
                        onClick={() => setZoomRange(null)}
                        title="Reset zoom to full range"
                      >
                        <RotateCcw size={12} /> Reset
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className={`btn btn-sm ${showChartParams ? "btn-primary" : ""}`}
                    style={{ padding: "3px 8px", fontSize: 11 }}
                    onClick={() => setShowChartParams((p) => !p)}
                    title="Customize Y-axis min/max, target line, chart height, and labels"
                  >
                    <SlidersHorizontal size={12} /> Graph Options
                  </button>
                </div>
              </div>

              {/* Collapsible Graph Parameters Strip */}
              {showChartParams && (
                <div
                  className="row-flex"
                  style={{
                    gap: 10,
                    flexWrap: "wrap",
                    padding: "8px 10px",
                    marginBottom: 8,
                    borderRadius: 6,
                    background: "var(--surface-alt)",
                    border: "1px solid var(--border-subtle)",
                    fontSize: 11,
                  }}
                >
                  <label className="row-flex muted" style={{ gap: 4 }}>
                    Y Min:
                    <input
                      className="input mono"
                      style={{ width: 68, height: 24, padding: "2px 6px", fontSize: 11 }}
                      value={yMinInput}
                      onChange={(e) => setYMinInput(e.target.value)}
                      placeholder="Auto"
                    />
                  </label>
                  <label className="row-flex muted" style={{ gap: 4 }}>
                    Y Max:
                    <input
                      className="input mono"
                      style={{ width: 68, height: 24, padding: "2px 6px", fontSize: 11 }}
                      value={yMaxInput}
                      onChange={(e) => setYMaxInput(e.target.value)}
                      placeholder="Auto"
                    />
                  </label>
                  <label className="row-flex muted" style={{ gap: 4 }}>
                    Target Line:
                    <input
                      className="input mono"
                      style={{ width: 68, height: 24, padding: "2px 6px", fontSize: 11 }}
                      value={targetLineInput}
                      onChange={(e) => setTargetLineInput(e.target.value)}
                      placeholder="None"
                    />
                  </label>
                  <label className="row-flex muted" style={{ gap: 4 }}>
                    Height:
                    <select
                      className="select"
                      style={{ width: 92, height: 24, padding: "1px 6px", fontSize: 11 }}
                      value={chartHeight}
                      onChange={(e) => setChartHeight(Number(e.target.value))}
                    >
                      <option value={260}>Compact</option>
                      <option value={350}>Standard</option>
                      <option value={480}>Tall</option>
                    </select>
                  </label>
                  <label className="row-flex" style={{ gap: 5, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={showValueLabels}
                      onChange={(e) => setShowValueLabels(e.target.checked)}
                    />
                    Value Labels
                  </label>
                  <label className="row-flex" style={{ gap: 5, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={fullXLabels}
                      onChange={(e) => setFullXLabels(e.target.checked)}
                    />
                    Full X Labels
                  </label>
                  {(yMinInput || yMaxInput || targetLineInput) && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ padding: "2px 7px", fontSize: 11 }}
                      onClick={() => {
                        setYMinInput("");
                        setYMaxInput("");
                        setTargetLineInput("");
                      }}
                    >
                      Clear Bounds
                    </button>
                  )}
                </div>
              )}

              <div
                className="mono"
                style={{
                  color: "var(--accent)",
                  minHeight: 18,
                  fontSize: 12,
                  marginBottom: 4,
                  textAlign: "right",
                }}
              >
                {hovered
                  ? `${data.row_labels[hovered.rowIdx]} · ${data.series_labels[hovered.seriesIdx]}: ${formatNum(data.matrix[hovered.rowIdx][hovered.seriesIdx])} (Row total: ${formatNum(data.row_totals[hovered.rowIdx])})`
                  : "Hover for exact values · Drag across graph to zoom"}
              </div>

              <svg
                ref={svgRef}
                viewBox={`0 0 ${svgW} ${svgH}`}
                style={{
                  width: "100%",
                  height: "auto",
                  display: "block",
                  userSelect: "none",
                  cursor: dragSelection ? "col-resize" : "crosshair",
                }}
                onMouseDown={handleSvgMouseDown}
                onMouseMove={handleSvgMouseMove}
                onMouseUp={finishDragZoom}
                onMouseLeave={() => {
                  if (dragSelection) finishDragZoom();
                }}
              >
                <defs>
                  <clipPath id="pivot-plot-clip">
                    <rect x={padL} y={padT} width={plotW} height={plotH} />
                  </clipPath>
                </defs>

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
                {chartStyle === "grouped" && (
                  <>
                    <g clipPath="url(#pivot-plot-clip)">
                      {visibleRowIndices.map((rIdx, visRowPos) => {
                        const groupW = plotW / visibleRowIndices.length;
                        const innerW = groupW * 0.78;
                        const barW = Math.max(
                          2,
                          innerW / Math.max(visibleSeriesIndices.length, 1)
                        );
                        const startX =
                          padL + visRowPos * groupW + (groupW - innerW) / 2;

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
                                <g key={sIdx}>
                                  <rect
                                    x={x}
                                    y={barY}
                                    width={Math.max(2, barW - 1)}
                                    height={barH}
                                    rx={2}
                                    fill={color}
                                    opacity={
                                      hovered === null || isHov ? 0.92 : 0.45
                                    }
                                    style={{ cursor: "pointer" }}
                                    onMouseEnter={() =>
                                      setHovered({
                                        rowIdx: rIdx,
                                        seriesIdx: sIdx,
                                      })
                                    }
                                    onMouseLeave={() => setHovered(null)}
                                  />
                                  {showValueLabels && barW >= 14 && (
                                    <text
                                      x={x + Math.max(2, barW - 1) / 2}
                                      y={Math.max(padT + 10, barY - 4)}
                                      textAnchor="middle"
                                      fill="#e2e8f0"
                                      fontSize="9.5"
                                      fontFamily="var(--font-mono)"
                                    >
                                      {formatNum(val)}
                                    </text>
                                  )}
                                </g>
                              );
                            })}
                          </g>
                        );
                      })}
                    </g>
                    {visibleRowIndices.map((rIdx, visRowPos) => {
                      const groupW = plotW / visibleRowIndices.length;
                      const cx = padL + visRowPos * groupW + groupW / 2;
                      return (
                        <text
                          key={rIdx}
                          x={cx}
                          y={padT + plotH + 14}
                          textAnchor="end"
                          transform={`rotate(${labelAngle} ${cx} ${padT + plotH + 14})`}
                          fill="#94a3b8"
                          fontSize="10"
                          fontFamily="var(--font-mono)"
                        >
                          {truncateLabel(data.row_labels[rIdx], labelMaxLen)}
                        </text>
                      );
                    })}
                  </>
                )}

                {/* Stacked Bar Chart */}
                {chartStyle === "stacked" && (
                  <>
                    <g clipPath="url(#pivot-plot-clip)">
                      {visibleRowIndices.map((rIdx, visRowPos) => {
                        const groupW = plotW / visibleRowIndices.length;
                        const barW = Math.max(4, groupW * 0.68);
                        const x =
                          padL + visRowPos * groupW + (groupW - barW) / 2;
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
                                  opacity={
                                    hovered === null || isHov ? 0.92 : 0.45
                                  }
                                  style={{ cursor: "pointer" }}
                                  onMouseEnter={() =>
                                    setHovered({
                                      rowIdx: rIdx,
                                      seriesIdx: sIdx,
                                    })
                                  }
                                  onMouseLeave={() => setHovered(null)}
                                />
                              );
                            })}
                            {showValueLabels && posAcc > 0 && (
                              <text
                                x={x + barW / 2}
                                y={Math.max(padT + 10, yToPx(posAcc) - 4)}
                                textAnchor="middle"
                                fill="#e2e8f0"
                                fontSize="9.5"
                                fontFamily="var(--font-mono)"
                              >
                                {formatNum(posAcc)}
                              </text>
                            )}
                          </g>
                        );
                      })}
                    </g>
                    {visibleRowIndices.map((rIdx, visRowPos) => {
                      const groupW = plotW / visibleRowIndices.length;
                      const cx = padL + visRowPos * groupW + groupW / 2;
                      return (
                        <text
                          key={rIdx}
                          x={cx}
                          y={padT + plotH + 14}
                          textAnchor="end"
                          transform={`rotate(${labelAngle} ${cx} ${padT + plotH + 14})`}
                          fill="#94a3b8"
                          fontSize="10"
                          fontFamily="var(--font-mono)"
                        >
                          {truncateLabel(data.row_labels[rIdx], labelMaxLen)}
                        </text>
                      );
                    })}
                  </>
                )}

                {/* Multi-Line Chart */}
                {chartStyle === "line" && (
                  <>
                    <g clipPath="url(#pivot-plot-clip)">
                      {visibleSeriesIndices.map((sIdx) => {
                        const color =
                          SERIES_PALETTE[sIdx % SERIES_PALETTE.length];
                        const pts = visibleRowIndices
                          .map((rIdx, visRowPos) => {
                            const cx =
                              visibleRowIndices.length === 1
                                ? padL + plotW / 2
                                : padL +
                                  (visRowPos / (visibleRowIndices.length - 1)) *
                                    plotW;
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
                            {visibleRowIndices.map((rIdx, visRowPos) => {
                              const cx =
                                visibleRowIndices.length === 1
                                  ? padL + plotW / 2
                                  : padL +
                                    (visRowPos /
                                      (visibleRowIndices.length - 1)) *
                                      plotW;
                              const val = data.matrix[rIdx][sIdx] ?? 0;
                              const cy = yToPx(val);
                              const isHov =
                                hovered?.rowIdx === rIdx &&
                                hovered?.seriesIdx === sIdx;
                              return (
                                <g key={rIdx}>
                                  <circle
                                    cx={cx}
                                    cy={cy}
                                    r={isHov ? 6 : 3.5}
                                    fill={isHov ? "#f8fafc" : color}
                                    stroke={color}
                                    strokeWidth="1.5"
                                    style={{ cursor: "pointer" }}
                                    onMouseEnter={() =>
                                      setHovered({
                                        rowIdx: rIdx,
                                        seriesIdx: sIdx,
                                      })
                                    }
                                    onMouseLeave={() => setHovered(null)}
                                  />
                                  {showValueLabels && (
                                    <text
                                      x={cx}
                                      y={Math.max(padT + 10, cy - 7)}
                                      textAnchor="middle"
                                      fill="#e2e8f0"
                                      fontSize="9.5"
                                      fontFamily="var(--font-mono)"
                                    >
                                      {formatNum(val)}
                                    </text>
                                  )}
                                </g>
                              );
                            })}
                          </g>
                        );
                      })}
                    </g>
                    {visibleRowIndices.map((rIdx, visRowPos) => {
                      const cx =
                        visibleRowIndices.length === 1
                          ? padL + plotW / 2
                          : padL +
                            (visRowPos / (visibleRowIndices.length - 1)) *
                              plotW;
                      const showLabel =
                        visibleRowIndices.length <= 18 ||
                        visRowPos %
                          Math.ceil(visibleRowIndices.length / 12) ===
                          0 ||
                        visRowPos === visibleRowIndices.length - 1;
                      if (!showLabel) return null;
                      return (
                        <text
                          key={rIdx}
                          x={cx}
                          y={padT + plotH + 14}
                          textAnchor="end"
                          transform={`rotate(${labelAngle} ${cx} ${padT + plotH + 14})`}
                          fill="#94a3b8"
                          fontSize="10"
                          fontFamily="var(--font-mono)"
                        >
                          {truncateLabel(data.row_labels[rIdx], labelMaxLen)}
                        </text>
                      );
                    })}
                  </>
                )}

                {/* Optional Horizontal Target / Reference Line */}
                {parsedTarget !== null &&
                  parsedTarget >= yMin &&
                  parsedTarget <= yMax && (
                    <g>
                      <line
                        x1={padL}
                        x2={svgW - padR}
                        y1={yToPx(parsedTarget)}
                        y2={yToPx(parsedTarget)}
                        stroke="#f43f5e"
                        strokeWidth="1.8"
                        strokeDasharray="6 4"
                      />
                      <rect
                        x={svgW - padR - 92}
                        y={yToPx(parsedTarget) - 18}
                        width={90}
                        height={16}
                        rx={3}
                        fill="rgba(244, 63, 94, 0.2)"
                        stroke="#f43f5e"
                        strokeWidth="0.8"
                      />
                      <text
                        x={svgW - padR - 47}
                        y={yToPx(parsedTarget) - 6}
                        textAnchor="middle"
                        fill="#fda4af"
                        fontSize="10"
                        fontFamily="var(--font-mono)"
                      >
                        Target: {formatNum(parsedTarget)}
                      </text>
                    </g>
                  )}

                {/* Drag-to-zoom translucent selection box */}
                {dragSelection &&
                  Math.abs(dragSelection.currentX - dragSelection.startX) > 4 && (
                    <rect
                      x={Math.min(dragSelection.startX, dragSelection.currentX)}
                      y={padT}
                      width={Math.abs(
                        dragSelection.currentX - dragSelection.startX
                      )}
                      height={plotH}
                      fill="rgba(56, 189, 248, 0.2)"
                      stroke="#38bdf8"
                      strokeWidth="1"
                      strokeDasharray="4 2"
                    />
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
