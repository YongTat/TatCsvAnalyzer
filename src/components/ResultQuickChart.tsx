import React, { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { BarChart3, RefreshCw } from "lucide-react";
import { ChartSeriesPayload } from "../types";

interface ResultQuickChartProps {
  resultId: string | null;
  columns: string[];
}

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

export const ResultQuickChart: React.FC<ResultQuickChartProps> = ({
  resultId,
  columns,
}) => {
  const [chartType, setChartType] = useState<"bar" | "line" | "histogram">(
    "bar"
  );
  const [xColumn, setXColumn] = useState<string>(columns[0] ?? "");
  const [aggregation, setAggregation] = useState<string>("count");
  const [yColumn, setYColumn] = useState<string>(
    columns[columns.length - 1] ?? ""
  );
  const [maxPoints, setMaxPoints] = useState<number>(20);
  const [data, setData] = useState<ChartSeriesPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  useEffect(() => {
    if (columns.length > 0 && !columns.includes(xColumn)) {
      setXColumn(columns[0]);
    }
    if (columns.length > 0 && !columns.includes(yColumn)) {
      setYColumn(columns[columns.length - 1]);
    }
  }, [columns, xColumn, yColumn]);

  const loadChart = async () => {
    if (!resultId || !xColumn) return;
    setLoading(true);
    setError(null);
    setHoveredIdx(null);
    try {
      const payload = await invoke<ChartSeriesPayload>(
        "get_result_chart_data",
        {
          resultId,
          chartType,
          xColumn,
          yColumn:
            chartType === "histogram" || aggregation === "count"
              ? null
              : yColumn,
          aggregation: chartType === "histogram" ? "count" : aggregation,
          maxPoints,
        }
      );
      setData(payload);
    } catch (err) {
      setError(String(err));
      setData(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (resultId && xColumn) {
      loadChart();
    }
  }, [resultId, chartType, xColumn, yColumn, aggregation, maxPoints]);

  if (!resultId || columns.length === 0) {
    return (
      <div className="muted" style={{ padding: 20, textAlign: "center" }}>
        Run a join pipeline to visualize results here.
      </div>
    );
  }

  const points = data?.points ?? [];
  const maxVal = points.reduce((m, p) => Math.max(m, p.value), 0);
  const minVal = points.reduce((m, p) => Math.min(m, p.value), 0);
  const yMax = maxVal === minVal ? (maxVal === 0 ? 1 : maxVal * 1.1) : maxVal;
  const yMin = Math.min(0, minVal);
  const yRange = yMax - yMin || 1;

  // Responsive SVG coordinate system
  const svgW = 860;
  const svgH = 340;
  const padL = 64;
  const padR = 24;
  const padT = 24;
  const padB = 76;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;

  const yToPx = (v: number) => padT + plotH - ((v - yMin) / yRange) * plotH;
  const zeroY = yToPx(0);
  const gridTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => yMin + t * yRange);

  const hovered =
    hoveredIdx !== null && points[hoveredIdx] ? points[hoveredIdx] : null;

  return (
    <div>
      <div
        className="row-flex"
        style={{
          marginBottom: 12,
          padding: 12,
          background: "var(--surface-alt)",
          border: "1px solid var(--border-subtle)",
          borderRadius: 8,
          justifyContent: "space-between",
        }}
      >
        <div className="row-flex" style={{ gap: 10 }}>
          <div>
            <label className="field-label">Chart Type</label>
            <select
              className="select"
              style={{ width: 130 }}
              value={chartType}
              onChange={(e) =>
                setChartType(e.target.value as "bar" | "line" | "histogram")
              }
            >
              <option value="bar">Bar (Top N)</option>
              <option value="line">Line</option>
              <option value="histogram">Histogram</option>
            </select>
          </div>

          <div>
            <label className="field-label">
              {chartType === "histogram"
                ? "Numeric Column"
                : "X / Group Column"}
            </label>
            <select
              className="select mono"
              style={{ width: 180 }}
              value={xColumn}
              onChange={(e) => setXColumn(e.target.value)}
            >
              {columns.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>

          {chartType !== "histogram" && (
            <div>
              <label className="field-label">Aggregation</label>
              <select
                className="select"
                style={{ width: 110 }}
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
          )}

          {chartType !== "histogram" && aggregation !== "count" && (
            <div>
              <label className="field-label">Y / Value Column</label>
              <select
                className="select mono"
                style={{ width: 180 }}
                value={yColumn}
                onChange={(e) => setYColumn(e.target.value)}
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
            <label className="field-label">
              {chartType === "histogram" ? "Bins" : "Max Points"}
            </label>
            <select
              className="select"
              style={{ width: 80 }}
              value={maxPoints}
              onChange={(e) => setMaxPoints(Number(e.target.value))}
            >
              <option value={10}>10</option>
              <option value={15}>15</option>
              <option value={20}>20</option>
              <option value={30}>30</option>
              <option value={40}>40</option>
            </select>
          </div>
        </div>

        <button
          className="btn btn-sm"
          onClick={loadChart}
          disabled={loading}
          style={{ alignSelf: "flex-end" }}
        >
          <RefreshCw size={13} /> {loading ? "Aggregating..." : "Refresh"}
        </button>
      </div>

      {error && <div className="alert alert-err">{error}</div>}

      {data && points.length > 0 && (
        <div
          style={{
            background: "var(--bg)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            padding: 12,
          }}
        >
          <div
            className="row-flex"
            style={{
              justifyContent: "space-between",
              marginBottom: 8,
              fontSize: 12,
            }}
          >
            <div className="row-flex muted">
              <BarChart3 size={14} color="#38bdf8" />
              <span>
                {data.chart_type === "histogram"
                  ? `Histogram of ${data.x_column} (${points.length} bins)`
                  : `${data.aggregation.toUpperCase()}(${data.y_column ?? "rows"}) by ${data.x_column} — showing ${points.length} of ${data.total_groups.toLocaleString()} groups`}
              </span>
            </div>
            <div className="mono" style={{ color: "var(--accent)", minHeight: 18 }}>
              {hovered
                ? `${hovered.label}: ${formatNum(hovered.value)}`
                : "Hover over bars/points for exact values"}
            </div>
          </div>

          <svg
            viewBox={`0 0 ${svgW} ${svgH}`}
            style={{ width: "100%", height: "auto", display: "block" }}
          >
            {/* Horizontal grid lines + Y axis labels */}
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

            {/* Axes */}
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

            {/* Bar or Histogram */}
            {data.chart_type !== "line" &&
              points.map((pt, idx) => {
                const slotW = plotW / points.length;
                const barW = Math.max(4, slotW * 0.72);
                const x = padL + idx * slotW + (slotW - barW) / 2;
                const valY = yToPx(pt.value);
                const barY = Math.min(valY, zeroY);
                const barH = Math.max(1, Math.abs(zeroY - valY));
                const isHovered = hoveredIdx === idx;

                return (
                  <g
                    key={idx}
                    onMouseEnter={() => setHoveredIdx(idx)}
                    onMouseLeave={() => setHoveredIdx(null)}
                    style={{ cursor: "pointer" }}
                  >
                    <rect
                      x={x}
                      y={barY}
                      width={barW}
                      height={barH}
                      rx={3}
                      fill={isHovered ? "#38bdf8" : "#0284c7"}
                      opacity={hoveredIdx === null || isHovered ? 0.92 : 0.55}
                    />
                    <text
                      x={x + barW / 2}
                      y={padT + plotH + 14}
                      textAnchor="end"
                      transform={`rotate(-35 ${x + barW / 2} ${padT + plotH + 14})`}
                      fill={isHovered ? "#f1f5f9" : "#94a3b8"}
                      fontSize="10"
                      fontFamily="var(--font-mono)"
                    >
                      {truncateLabel(pt.label)}
                    </text>
                  </g>
                );
              })}

            {/* Line chart */}
            {data.chart_type === "line" && (
              <>
                <polyline
                  fill="none"
                  stroke="#38bdf8"
                  strokeWidth="2.5"
                  points={points
                    .map((pt, idx) => {
                      const cx =
                        points.length === 1
                          ? padL + plotW / 2
                          : padL + (idx / (points.length - 1)) * plotW;
                      const cy = yToPx(pt.value);
                      return `${cx},${cy}`;
                    })
                    .join(" ")}
                />
                {points.map((pt, idx) => {
                  const cx =
                    points.length === 1
                      ? padL + plotW / 2
                      : padL + (idx / (points.length - 1)) * plotW;
                  const cy = yToPx(pt.value);
                  const isHovered = hoveredIdx === idx;
                  const showLabel =
                    points.length <= 16 ||
                    idx % Math.ceil(points.length / 12) === 0 ||
                    idx === points.length - 1;

                  return (
                    <g
                      key={idx}
                      onMouseEnter={() => setHoveredIdx(idx)}
                      onMouseLeave={() => setHoveredIdx(null)}
                      style={{ cursor: "pointer" }}
                    >
                      <circle
                        cx={cx}
                        cy={cy}
                        r={isHovered ? 6 : 4}
                        fill={isHovered ? "#f8fafc" : "#38bdf8"}
                        stroke="#0284c7"
                        strokeWidth="2"
                      />
                      {showLabel && (
                        <text
                          x={cx}
                          y={padT + plotH + 14}
                          textAnchor="end"
                          transform={`rotate(-35 ${cx} ${padT + plotH + 14})`}
                          fill={isHovered ? "#f1f5f9" : "#94a3b8"}
                          fontSize="10"
                          fontFamily="var(--font-mono)"
                        >
                          {truncateLabel(pt.label)}
                        </text>
                      )}
                    </g>
                  );
                })}
              </>
            )}
          </svg>
        </div>
      )}
    </div>
  );
};
