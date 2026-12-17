import React, { useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, ChevronLeft, ChevronRight, Maximize2 } from "lucide-react";
import { PreviewPage } from "../types";
import { SearchableSelect } from "./SearchableSelect";

interface VirtualPreviewTableProps {
  page: PreviewPage | null;
  loading: boolean;
  onPageChange: (nextOffset: number) => void;
  onLimitChange: (nextLimit: number) => void;
}

const MIN_COL_WIDTH = 64;
const MAX_AUTO_COL_WIDTH = 360;
const MAX_DRAG_COL_WIDTH = 680;

function computeAutoWidths(columns: string[], rows: string[][]): number[] {
  const sampleCount = Math.min(rows.length, 60);
  return columns.map((colName, cIdx) => {
    let maxLen = colName.length;
    for (let r = 0; r < sampleCount; r++) {
      const cell = rows[r]?.[cIdx] ?? "";
      if (cell.length > maxLen) {
        maxLen = cell.length;
      }
    }
    const px = maxLen * 8 + 28;
    return Math.max(84, Math.min(MAX_AUTO_COL_WIDTH, px));
  });
}

export const VirtualPreviewTable: React.FC<VirtualPreviewTableProps> = ({
  page,
  loading,
  onPageChange,
  onLimitChange,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);

  const rows = page?.rows ?? [];
  const columns = page?.columns ?? [];
  const columnsKey = columns.join("\0");

  const [customWidths, setCustomWidths] = useState<Record<number, number>>({});
  const [copiedCell, setCopiedCell] = useState<{
    key: string;
    preview: string;
  } | null>(null);
  const [flashedColIdx, setFlashedColIdx] = useState<number | null>(null);

  // Reset manual column widths when switching to a table with different columns
  useEffect(() => {
    setCustomWidths({});
    setFlashedColIdx(null);
  }, [columnsKey]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
      }
    };
  }, []);

  const autoWidths = useMemo(
    () => computeAutoWidths(columns, rows),
    [columns, rows]
  );

  const colWidths = useMemo(
    () => columns.map((_, idx) => customWidths[idx] ?? autoWidths[idx] ?? 140),
    [columns, customWidths, autoWidths]
  );

  const colOffsets = useMemo(() => {
    const offsets: number[] = [];
    let acc = 0;
    for (const w of colWidths) {
      offsets.push(acc);
      acc += w;
    }
    return offsets;
  }, [colWidths]);

  const totalTableWidth = useMemo(
    () => Math.max(colWidths.reduce((sum, w) => sum + w, 0), 200),
    [colWidths]
  );

  const columnJumpOptions = useMemo(
    () =>
      columns.map((c, idx) => ({
        value: String(idx),
        label: c,
        meta: `#${idx + 1}`,
      })),
    [columns]
  );

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 32,
    overscan: 12,
  });

  const handleJumpToColumn = (rawIdx: string) => {
    const idx = Number(rawIdx);
    if (!Number.isFinite(idx) || idx < 0 || idx >= columns.length) return;
    const scroller = scrollRef.current;
    if (scroller) {
      const targetLeft = Math.max(0, (colOffsets[idx] ?? 0) - 24);
      scroller.scrollTo({ left: targetLeft, behavior: "smooth" });
    }
    setFlashedColIdx(idx);
    if (flashTimerRef.current !== null) {
      window.clearTimeout(flashTimerRef.current);
    }
    flashTimerRef.current = window.setTimeout(() => {
      setFlashedColIdx(null);
    }, 1800);
  };

  const handleTableWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.shiftKey && Math.abs(e.deltaY) > 0) {
      const scroller = scrollRef.current;
      if (scroller && scroller.scrollWidth > scroller.clientWidth) {
        e.preventDefault();
        scroller.scrollLeft += e.deltaY;
      }
    }
  };

  const handleCopyText = async (text: string, cellKey: string) => {
    try {
      await navigator.clipboard.writeText(text);
      const preview =
        text.length > 36 ? `${text.slice(0, 35)}…` : text === "" ? "(empty)" : text;
      setCopiedCell({ key: cellKey, preview });
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedCell(null);
      }, 1800);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const startResize = (colIdx: number, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = colWidths[colIdx] ?? 140;

    const onMove = (moveEvent: MouseEvent) => {
      const delta = moveEvent.clientX - startX;
      const nextW = Math.max(
        MIN_COL_WIDTH,
        Math.min(MAX_DRAG_COL_WIDTH, Math.round(startW + delta))
      );
      setCustomWidths((prev) => ({ ...prev, [colIdx]: nextW }));
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
    };

    document.body.style.cursor = "col-resize";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const resetColumnWidth = (colIdx: number, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setCustomWidths((prev) => {
      const next = { ...prev };
      delete next[colIdx];
      return next;
    });
  };

  if (!page) {
    return (
      <div className="muted" style={{ padding: 20, textAlign: "center" }}>
        Run a join pipeline or inspect a CSV to preview paginated results here.
      </div>
    );
  }

  const startRow = page.total_rows === 0 ? 0 : page.offset + 1;
  const endRow = Math.min(page.offset + page.rows.length, page.total_rows);
  const canPrev = page.offset > 0 && !loading;
  const canNext = page.offset + page.limit < page.total_rows && !loading;
  const hasCustomWidths = Object.keys(customWidths).length > 0;

  return (
    <div>
      <div
        className="row-flex"
        style={{
          justifyContent: "space-between",
          marginBottom: 10,
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <div className="row-flex" style={{ gap: 10, flexWrap: "wrap" }}>
          <div className="muted" style={{ fontSize: 12 }}>
            Showing <strong>{startRow.toLocaleString()}</strong>–
            <strong>{endRow.toLocaleString()}</strong> of{" "}
            <strong>{page.total_rows.toLocaleString()}</strong> rows (
            {columns.length} columns)
          </div>

          {copiedCell ? (
            <span
              className="badge badge-ok row-flex"
              style={{ gap: 4, fontSize: 11 }}
            >
              <Check size={12} />
              Copied: <span className="mono">{copiedCell.preview}</span>
            </span>
          ) : (
            <span className="muted" style={{ fontSize: 11 }}>
              Click cell to copy · Shift+Scroll for horizontal · Drag edge to
              resize
            </span>
          )}
        </div>

        <div className="row-flex" style={{ flexWrap: "wrap", gap: 6 }}>
          {columns.length > 4 && (
            <div style={{ width: 190 }}>
              <SearchableSelect
                options={columnJumpOptions}
                value=""
                onChange={handleJumpToColumn}
                placeholder="Jump to column…"
                searchPlaceholder="Search column name..."
                emptyMessage="No matching columns"
              />
            </div>
          )}

          {hasCustomWidths && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setCustomWidths({})}
              title="Reset all columns to auto-fit widths"
            >
              <Maximize2 size={12} />
              Auto-fit
            </button>
          )}

          <label className="muted" style={{ fontSize: 12 }}>
            Page size:
          </label>
          <select
            className="select"
            style={{ width: 90 }}
            value={page.limit}
            onChange={(e) => onLimitChange(Number(e.target.value))}
            disabled={loading}
          >
            <option value={50}>50</option>
            <option value={100}>100</option>
            <option value={250}>250</option>
            <option value={500}>500</option>
          </select>

          <button
            className="btn btn-sm"
            disabled={!canPrev}
            onClick={() => onPageChange(Math.max(0, page.offset - page.limit))}
          >
            <ChevronLeft size={14} />
            Prev
          </button>
          <button
            className="btn btn-sm"
            disabled={!canNext}
            onClick={() => onPageChange(page.offset + page.limit)}
          >
            Next
            <ChevronRight size={14} />
          </button>
        </div>
      </div>

      <div className="vtable-wrap">
        <div
          ref={scrollRef}
          className="vtable-scroll"
          onWheel={handleTableWheel}
        >
          <div style={{ width: `${totalTableWidth}px`, minWidth: "100%" }}>
            <div className="vtable-header">
              {columns.map((colName, cIdx) => {
                const w = colWidths[cIdx] ?? 140;
                const hdrKey = `hdr:${cIdx}`;
                const isCopied = copiedCell?.key === hdrKey;
                const isFlashed = flashedColIdx === cIdx;
                return (
                  <div
                    key={`${colName}-${cIdx}`}
                    className="vtable-cell"
                    onClick={() => handleCopyText(colName, hdrKey)}
                    title={`${colName} (click to copy column name)`}
                    style={{
                      flex: `0 0 ${w}px`,
                      width: w,
                      position: "relative",
                      cursor: "pointer",
                      userSelect: "none",
                      background:
                        isCopied || isFlashed
                          ? "rgba(56, 189, 248, 0.28)"
                          : undefined,
                      boxShadow: isFlashed
                        ? "inset 0 -2px 0 #38bdf8"
                        : undefined,
                      transition: "background 0.2s ease",
                    }}
                  >
                    <span
                      style={{
                        display: "block",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        paddingRight: 6,
                      }}
                    >
                      {colName}
                    </span>
                    <div
                      onMouseDown={(e) => startResize(cIdx, e)}
                      onDoubleClick={(e) => resetColumnWidth(cIdx, e)}
                      onClick={(e) => e.stopPropagation()}
                      title="Drag to resize column (double-click to auto-fit)"
                      style={{
                        position: "absolute",
                        top: 0,
                        right: 0,
                        width: 7,
                        height: "100%",
                        cursor: "col-resize",
                        zIndex: 3,
                      }}
                    />
                  </div>
                );
              })}
            </div>

            <div
              style={{
                height: `${rowVirtualizer.getTotalSize()}px`,
                position: "relative",
              }}
            >
              {rowVirtualizer.getVirtualItems().map((vRow) => {
                const row = rows[vRow.index];
                return (
                  <div
                    key={vRow.key}
                    className="vtable-row"
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      height: `${vRow.size}px`,
                      transform: `translateY(${vRow.start}px)`,
                    }}
                  >
                    {row.map((val, cIdx) => {
                      const w = colWidths[cIdx] ?? 140;
                      const cellKey = `${vRow.index}:${cIdx}`;
                      const isCopied = copiedCell?.key === cellKey;
                      return (
                        <div
                          key={cIdx}
                          className="vtable-cell"
                          onClick={() => handleCopyText(val, cellKey)}
                          title={
                            val === ""
                              ? "null (click to copy empty)"
                              : `${val} (click to copy)`
                          }
                          style={{
                            flex: `0 0 ${w}px`,
                            width: w,
                            cursor: "pointer",
                            background: isCopied
                              ? "rgba(56, 189, 248, 0.24)"
                              : undefined,
                            boxShadow: isCopied
                              ? "inset 0 0 0 1px #38bdf8"
                              : undefined,
                            transition: "background 0.15s ease",
                          }}
                        >
                          {val === "" ? (
                            <span className="muted">null</span>
                          ) : (
                            val
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
