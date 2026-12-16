import React, { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { BarChart3, Copy, RefreshCw, Table2 } from "lucide-react";
import { PivotDataPayload } from "../types";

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

function truncateLabel(label: string, maxLen = 14): string {
  return label.length > maxLen ? `${label.slice(0, maxLen - 1)}…` : label;
}

export const ResultPivotView: React.FC<ResultPivotViewProps> = ({
  resultId,
  columns,
}) => {
  const [rowColumn, setRowColumn] = useState<string>(columns[0] ?? "");
  const [seriesColumn, setSeriesColumn] = useState<string>(
    columns.length > 1 ? columns[1] : ""
  );
  const [aggregation, setAggregation] = useState<string>("count");
  const [valueColumn, setValueColumn] = useState<string>(
    columns[columns.length - 1] ?? ""
  );
  const [chartStyle, setChartStyle] = useState<
    "grouped" | "stacked" | "line" | "table_only"
  >("grouped");
  const [sortBy, setSortBy] = useState<"total_desc" | "label_asc">(
    "total_desc"
  );
  const [maxRows, setMaxRows] = useState<number>(20);
  const [maxSeries, setMaxSeries] = useState<number>(8);
  const [filterColumn, setFilterColumn] = useState<string>("");
  const [filterValue, setFilterValue] = useState<string>("");

  const [data, setData] = useState<PivotDataPayload | null>(null);
  const [hiddenSeries, setHiddenSeries] = useState<Set<string>>(new Set());
  const [hovered, setHovered] = useState<{
    rowIdx: number;
    seriesIdx: number;
  } | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [copyMsg, setCopyMsg] = useState<string | null>(null);

  useEffect(() => {
    if (columns.length > 0 && !columns.includes(rowColumn)) {
      setRowColumn(columns[0]);
    }
    if (seriesColumn && !columns.includes(seriesColumn)) {
      setSeriesColumn("");
    }
    if (columns.length > 0 && !columns.includes(valueColumn)) {
      setValueColumn(columns[columns.length - 1]);
    }
  }, [columns, rowColumn, seriesColumn, valueColumn]);

  const loadPivot = async () => {
    if (!resultId || !rowColumn) return;
    setLoading(true);
    setError(null);
    setHovered(null);
    try {
      const payload = await invoke<PivotDataPayload>("get_result_pivot_data", {
        resultId,
        rowColumn,
        seriesColumn: seriesColumn || null,
        valueColumn: aggregation === "count" ? null : valueColumn,
        aggregation,
        filterColumn: filterColumn || null,
        filterValue: filterValue.trim() || null,
        sortBy,
        maxRows,
        maxSeries,
      });
      setData(payload);
      setHiddenSeries(new Set());
    } catch (err) {
      setError(String(err));
      setData(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (resultId && rowColumn) {
      loadPivot();
    }
  }, [
    resultId,
    rowColumn,
    seriesColumn,
    valueColumn,
    aggregation,
    sortBy,
    maxRows,
    maxSeries,
  ]);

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

  const handleCopyPivotCsv = async () => {
    if (!data) return;
    const esc = (s: string) =>
      s.includes(",") || s.includes('"')
        ? `"${s.replace(/"/g, '""')}"`
        : s;
    const header = [
      esc(data.row_column),
      ...visibleSeriesIndices.map((sIdx) => esc(data.series_labels[sIdx])),
      "Total",
    ].join(",");

    const lines = data.row_labels.map((rLbl, rIdx) => {
      const vals = visibleSeriesIndices.map((sIdx) => data.matrix[rIdx][sIdx]);
      const rowTotal = vals.reduce((a, b) => a + b, 0);
      return [esc(rLbl), ...vals.map((v) => String(v)), String(rowTotal)].join(
        ","
      );
    });

    const colTotals = visibleSeriesIndices.map((sIdx) =>
      data.row_labels.reduce((sum, _, rIdx) => sum + data.matrix[rIdx][sIdx], 0)
    );
    const grand = colTotals.reduce((a, b) => a + b, 0);
    lines.push(
      ["Grand Total", ...colTotals.map(String), String(grand)].join(",")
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
        Run a join pipeline to build a Pivot Chart &amp; Table here.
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
      {/* Excel-style Pivot Controls */}
      <div
        style={{
          padding: 12,
          marginBottom: 12,
          background: "var(--surface-alt)",
          border: "1px solid var(--border-subtle)",
          borderRadius: 8,
        }}
      >
        <div className="row-flex" style={{ gap: 10, marginBottom: 10 }}>
          <div>
            <label className="field-label">Rows (X-Axis)</label>
            <select
              className="select mono"
              style={{ width: 165 }}
              value={rowColumn}
              onChange={(e) => setRowColumn(e.target.value)}
            >
              {columns.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="field-label">Columns / Series (Legend)</label>
            <select
              className="select mono"
              style={{ width: 165 }}
              value={seriesColumn}
              onChange={(e) => setSeriesColumn(e.target.value)}
            >
              <option value="">(None — 1D)</option>
              {columns
                .filter((c) => c !== rowColumn)
                .map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
            </select>
          </div>

          <div>
            <label className="field-label">Aggregation</label>
            <select
              className="select"
              style={{ width: 105 }}
              value={aggregation}
              onChange={(e) => setAggregation(e.target.value)}
            >
              <option value="count">Count</option>
              <option value="sum">Sum</option>
              <option value="mean">Mean</option>
              <option value="min">Min</option>
              <option value="max">Max</option>
            </select>
          </div>

          {aggregation !== "count" && (
            <div>
              <label className="field-label">Values Column</label>
              <select
                className="select mono"
                style={{ width: 165 }}
                value={valueColumn}
                onChange={(e) => setValueColumn(e.target.value)}
              >
                {columns.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className="field-label">Chart Style</label>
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
          </div>

          <div>
            <label className="field-label">Sort Rows</label>
            <select
              className="select"
              style={{ width: 115 }}
              value={sortBy}
              onChange={(e) =>
                setSortBy(e.target.value as "total_desc" | "label_asc")
              }
            >
              <option value="total_desc">Value ↓</option>
              <option value="label_asc">Label A–Z</option>
            </select>
          </div>
        </div>

        {/* Second row: Quick Filter + Limits + Apply */}
        <div
          className="row-flex"
          style={{ justifyContent: "space-between", gap: 10 }}
        >
          <div className="row-flex" style={{ gap: 8 }}>
            <span className="field-label" style={{ marginBottom: 0 }}>
              Quick Filter:
            </span>
            <select
              className="select mono"
              style={{ width: 155 }}
              value={filterColumn}
              onChange={(e) => setFilterColumn(e.target.value)}
            >
              <option value="">(No filter)</option>
              {columns.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            {filterColumn && (
              <input
                className="input mono"
                style={{ width: 180 }}
                value={filterValue}
                onChange={(e) => setFilterValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") loadPivot();
                }}
                placeholder="contains text..."
              />
            )}
            <label className="row-flex muted" style={{ fontSize: 12, gap: 4 }}>
              Rows:
              <select
                className="select"
                style={{ width: 68 }}
                value={maxRows}
                onChange={(e) => setMaxRows(Number(e.target.value))}
              >
                <option value={10}>10</option>
                <option value={20}>20</option>
                <option value={30}>30</option>
                <option value={50}>50</option>
              </select>
            </label>
            {seriesColumn && (
              <label
                className="row-flex muted"
                style={{ fontSize: 12, gap: 4 }}
              >
                Series:
                <select
                  className="select"
                  style={{ width: 64 }}
                  value={maxSeries}
                  onChange={(e) => setMaxSeries(Number(e.target.value))}
                >
                  <option value={5}>5</option>
                  <option value={8}>8</option>
                  <option value={12}>12</option>
                  <option value={15}>15</option>
                </select>
              </label>
            )}
          </div>

          <div className="row-flex" style={{ gap: 6 }}>
            <button
              className="btn btn-sm btn-primary"
              onClick={loadPivot}
              disabled={loading}
            >
              <RefreshCw size={13} /> {loading ? "Computing..." : "Update Pivot"}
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
              Showing {data.row_labels.length}/{data.total_rows_matched} rows
              {data.series_column
                ? ` × ${data.series_labels.length}/${data.total_series_matched} series`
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
                    {data.aggregation.toUpperCase()}(
                    {data.value_column ?? "rows"}) by {data.row_column}
                    {data.series_column ? ` × ${data.series_column}` : ""}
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

          {/* Synchronized 2D Pivot Table */}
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
              Pivot Table ({data.row_column}
              {data.series_column ? ` × ${data.series_column}` : ""})
            </div>
            <div style={{ overflowX: "auto", maxHeight: 320, overflowY: "auto" }}>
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
                    <th
                      style={{
                        textAlign: "left",
                        padding: "7px 10px",
                        borderRight: "1px solid var(--border-subtle)",
                      }}
                    >
                      {data.row_column}
                    </th>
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
                    <th style={{ textAlign: "right", padding: "7px 10px" }}>
                      Total
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.row_labels.map((rLbl, rIdx) => {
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
                        <td
                          style={{
                            padding: "6px 10px",
                            borderRight: "1px solid var(--border-subtle)",
                            fontWeight: 600,
                          }}
                        >
                          {rLbl}
                        </td>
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
