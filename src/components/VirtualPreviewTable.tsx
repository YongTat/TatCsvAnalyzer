import React, { useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronLeft,
  ChevronRight,
  Filter,
  GripVertical,
  Maximize2,
  RotateCcw,
  X,
} from "lucide-react";
import { PreviewPage } from "../types";
import { SearchableSelect } from "./SearchableSelect";

export interface TableColumnFilter {
  col: string;
  val: string;
  nullsOnly: boolean;
  selectedValues?: string[];
}

export interface TableSortSpec {
  col: string;
  desc: boolean;
}

export interface ColumnDistinctValuesResponse {
  column: string;
  total_distinct: number;
  truncated: boolean;
  values: Array<{ value: string; count: number }>;
}

interface VirtualPreviewTableProps {
  page: PreviewPage | null;
  loading: boolean;
  onPageChange: (nextOffset: number) => void;
  onLimitChange: (nextLimit: number) => void;
  activeFilters?: TableColumnFilter[];
  unfilteredTotalRows?: number;
  onFiltersChange?: (next: TableColumnFilter[]) => void;
  onFetchDistinctValues?: (
    colName: string,
    otherFilters: TableColumnFilter[],
    search: string
  ) => Promise<ColumnDistinctValuesResponse>;
  sort?: TableSortSpec | null;
  onSortChange?: (next: TableSortSpec | null) => void;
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
    const px = maxLen * 8 + 42;
    return Math.max(92, Math.min(MAX_AUTO_COL_WIDTH, px));
  });
}

function isFilterActive(f: TableColumnFilter): boolean {
  return Boolean(
    f.col.trim() &&
      (f.nullsOnly ||
        f.val.trim() ||
        (f.selectedValues && f.selectedValues.length > 0))
  );
}

export const VirtualPreviewTable: React.FC<VirtualPreviewTableProps> = ({
  page,
  loading,
  onPageChange,
  onLimitChange,
  activeFilters = [],
  unfilteredTotalRows,
  onFiltersChange,
  onFetchDistinctValues,
  sort = null,
  onSortChange,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const justDraggedRef = useRef<boolean>(false);
  const headerCellRefs = useRef<Record<number, HTMLDivElement | null>>({});

  const rows = page?.rows ?? [];
  const columns = page?.columns ?? [];
  const columnsKey = columns.join("\0");

  const [customWidths, setCustomWidths] = useState<Record<number, number>>({});
  const [colOrder, setColOrder] = useState<number[]>(() =>
    columns.map((_, idx) => idx)
  );
  const [dragColIdx, setDragColIdx] = useState<number | null>(null);
  const [dropTargetIdx, setDropTargetIdx] = useState<number | null>(null);
  const [dragGhost, setDragGhost] = useState<{
    colName: string;
    x: number;
    y: number;
  } | null>(null);

  const [copiedCell, setCopiedCell] = useState<{
    key: string;
    preview: string;
  } | null>(null);
  const [flashedColIdx, setFlashedColIdx] = useState<number | null>(null);

  // In-header column filter popover state
  const [filterPopover, setFilterPopover] = useState<{
    colName: string;
    top: number;
    left: number;
  } | null>(null);
  const [draftVal, setDraftVal] = useState<string>("");
  const [draftNullsOnly, setDraftNullsOnly] = useState<boolean>(false);
  const [draftSelected, setDraftSelected] = useState<string[]>([]);

  // Lazy distinct values checklist state
  const [distinctData, setDistinctData] =
    useState<ColumnDistinctValuesResponse | null>(null);
  const [distinctLoading, setDistinctLoading] = useState<boolean>(false);
  const [distinctError, setDistinctError] = useState<string | null>(null);

  const effectiveFilters = useMemo(
    () => activeFilters.filter(isFilterActive),
    [activeFilters]
  );

  // Reset manual column widths & order when switching to a table with different columns
  useEffect(() => {
    setCustomWidths({});
    setColOrder(columns.map((_, idx) => idx));
    setFlashedColIdx(null);
    setFilterPopover(null);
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

  // Close filter popover on outside click or Escape
  useEffect(() => {
    if (!filterPopover) return;
    const timer = window.setTimeout(() => filterInputRef.current?.focus(), 0);
    const onMouseDown = (e: MouseEvent) => {
      if (popoverRef.current?.contains(e.target as Node)) return;
      setFilterPopover(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFilterPopover(null);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [filterPopover]);

  // Lazily fetch distinct values for the open filter popover (cascading from other active filters)
  useEffect(() => {
    if (!filterPopover || !onFetchDistinctValues) return;
    let cancelled = false;
    const colLower = filterPopover.colName.toLowerCase();
    const otherFilters = effectiveFilters.filter(
      (f) => f.col.trim().toLowerCase() !== colLower
    );

    const timer = window.setTimeout(() => {
      setDistinctLoading(true);
      setDistinctError(null);
      onFetchDistinctValues(filterPopover.colName, otherFilters, draftVal)
        .then((res) => {
          if (!cancelled) {
            setDistinctData(res);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setDistinctError(String(err));
            setDistinctData(null);
          }
        })
        .finally(() => {
          if (!cancelled) {
            setDistinctLoading(false);
          }
        });
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [filterPopover, draftVal, effectiveFilters, onFetchDistinctValues]);

  const effectiveOrder = useMemo(() => {
    if (colOrder.length === columns.length) return colOrder;
    return columns.map((_, idx) => idx);
  }, [colOrder, columns]);

  const isReordered = useMemo(
    () => effectiveOrder.some((origIdx, dispIdx) => origIdx !== dispIdx),
    [effectiveOrder]
  );

  const autoWidths = useMemo(
    () => computeAutoWidths(columns, rows),
    [columns, rows]
  );

  const widthByOrigIdx = useMemo(
    () => columns.map((_, idx) => customWidths[idx] ?? autoWidths[idx] ?? 140),
    [columns, customWidths, autoWidths]
  );

  const offsetByOrigIdx = useMemo(() => {
    const offsets: Record<number, number> = {};
    let acc = 0;
    for (const origIdx of effectiveOrder) {
      offsets[origIdx] = acc;
      acc += widthByOrigIdx[origIdx] ?? 140;
    }
    return offsets;
  }, [effectiveOrder, widthByOrigIdx]);

  const totalTableWidth = useMemo(
    () =>
      Math.max(
        effectiveOrder.reduce(
          (sum, origIdx) => sum + (widthByOrigIdx[origIdx] ?? 140),
          0
        ),
        200
      ),
    [effectiveOrder, widthByOrigIdx]
  );

  const columnJumpOptions = useMemo(
    () =>
      effectiveOrder.map((origIdx, dispIdx) => ({
        value: String(origIdx),
        label: columns[origIdx],
        meta: `#${dispIdx + 1}`,
      })),
    [effectiveOrder, columns]
  );

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 32,
    overscan: 12,
  });

  const handleJumpToColumn = (rawOrigIdx: string) => {
    const origIdx = Number(rawOrigIdx);
    if (!Number.isFinite(origIdx) || origIdx < 0 || origIdx >= columns.length)
      return;
    const scroller = scrollRef.current;
    if (scroller) {
      const targetLeft = Math.max(0, (offsetByOrigIdx[origIdx] ?? 0) - 24);
      scroller.scrollTo({ left: targetLeft, behavior: "smooth" });
    }
    setFlashedColIdx(origIdx);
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
        text.length > 36
          ? `${text.slice(0, 35)}…`
          : text === ""
            ? "(empty)"
            : text;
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

  const startResize = (origIdx: number, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = widthByOrigIdx[origIdx] ?? 140;

    const onMove = (moveEvent: MouseEvent) => {
      const delta = moveEvent.clientX - startX;
      const nextW = Math.max(
        MIN_COL_WIDTH,
        Math.min(MAX_DRAG_COL_WIDTH, Math.round(startW + delta))
      );
      setCustomWidths((prev) => ({ ...prev, [origIdx]: nextW }));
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

  const resetColumnWidth = (origIdx: number, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setCustomWidths((prev) => {
      const next = { ...prev };
      delete next[origIdx];
      return next;
    });
  };

  const startColDrag = (
    origIdx: number,
    colName: string,
    e: React.MouseEvent
  ) => {
    if (e.button !== 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let active = false;
    let latestTarget: number | null = null;

    const findTargetCol = (clientX: number): number | null => {
      let closestIdx: number | null = null;
      let closestDist = Number.POSITIVE_INFINITY;
      for (const idx of effectiveOrder) {
        const el = headerCellRefs.current[idx];
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (clientX >= rect.left && clientX <= rect.right) {
          return idx;
        }
        const dist = Math.min(
          Math.abs(clientX - rect.left),
          Math.abs(clientX - rect.right)
        );
        if (dist < closestDist) {
          closestDist = dist;
          closestIdx = idx;
        }
      }
      return closestIdx;
    };

    const onMove = (mv: MouseEvent) => {
      if (!active) {
        if (Math.hypot(mv.clientX - startX, mv.clientY - startY) < 5) return;
        active = true;
        justDraggedRef.current = true;
        setDragColIdx(origIdx);
        document.body.style.cursor = "grabbing";
        document.body.style.userSelect = "none";
      }

      setDragGhost({ colName, x: mv.clientX, y: mv.clientY });

      const scroller = scrollRef.current;
      if (scroller && scroller.scrollWidth > scroller.clientWidth) {
        const rect = scroller.getBoundingClientRect();
        if (mv.clientX < rect.left + 44) {
          scroller.scrollLeft -= 18;
        } else if (mv.clientX > rect.right - 44) {
          scroller.scrollLeft += 18;
        }
      }

      latestTarget = findTargetCol(mv.clientX);
      setDropTargetIdx(latestTarget);
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";

      if (active && latestTarget !== null && latestTarget !== origIdx) {
        const target = latestTarget;
        setColOrder((prev) => {
          const base =
            prev.length === columns.length
              ? [...prev]
              : columns.map((_, i) => i);
          const fromPos = base.indexOf(origIdx);
          const toPos = base.indexOf(target);
          if (fromPos < 0 || toPos < 0) return base;
          const [moved] = base.splice(fromPos, 1);
          base.splice(toPos, 0, moved);
          return base;
        });
      }

      setDragColIdx(null);
      setDropTargetIdx(null);
      setDragGhost(null);

      if (active) {
        window.setTimeout(() => {
          justDraggedRef.current = false;
        }, 0);
      }
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const openColumnFilter = (colName: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const popoverWidth = 296;
    const popoverEstHeight = onFetchDistinctValues ? 360 : 180;
    const left = Math.max(
      12,
      Math.min(rect.left, window.innerWidth - popoverWidth - 12)
    );
    const top = Math.max(
      12,
      Math.min(rect.bottom + 6, window.innerHeight - popoverEstHeight - 12)
    );

    const existing = effectiveFilters.find(
      (f) => f.col.toLowerCase() === colName.toLowerCase()
    );
    if (existing) {
      setDraftVal(existing.val);
      setDraftNullsOnly(existing.nullsOnly);
      setDraftSelected(existing.selectedValues ? [...existing.selectedValues] : []);
    } else {
      setDraftVal("");
      setDraftNullsOnly(false);
      setDraftSelected([]);
    }
    setDistinctData(null);
    setDistinctError(null);
    setFilterPopover({ colName, top, left });
  };

  const upsertColumnFilter = (nextEntry: TableColumnFilter | null, colName: string) => {
    if (!onFiltersChange) return;
    const colLower = colName.toLowerCase();
    const rest = effectiveFilters.filter((f) => f.col.toLowerCase() !== colLower);
    if (nextEntry && isFilterActive(nextEntry)) {
      onFiltersChange([...rest, nextEntry]);
    } else {
      onFiltersChange(rest);
    }
  };

  const applyHeaderFilter = () => {
    if (!filterPopover || !onFiltersChange) return;
    const colName = filterPopover.colName;
    if (draftNullsOnly) {
      upsertColumnFilter(
        { col: colName, val: "", nullsOnly: true, selectedValues: [] },
        colName
      );
    } else if (draftSelected.length > 0) {
      upsertColumnFilter(
        { col: colName, val: "", nullsOnly: false, selectedValues: draftSelected },
        colName
      );
    } else if (draftVal.trim()) {
      upsertColumnFilter(
        { col: colName, val: draftVal.trim(), nullsOnly: false, selectedValues: [] },
        colName
      );
    } else {
      upsertColumnFilter(null, colName);
    }
    setFilterPopover(null);
  };

  const clearHeaderFilter = (colName?: string) => {
    if (!onFiltersChange) return;
    const target = colName ?? filterPopover?.colName;
    if (!target) return;
    upsertColumnFilter(null, target);
    setFilterPopover(null);
  };

  const toggleDistinctValue = (val: string) => {
    setDraftSelected((prev) =>
      prev.includes(val) ? prev.filter((v) => v !== val) : [...prev, val]
    );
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
  const hasAnyFilter = effectiveFilters.length > 0;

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
        <div className="row-flex" style={{ gap: 8, flexWrap: "wrap" }}>
          <div className="muted" style={{ fontSize: 12 }}>
            Showing <strong>{startRow.toLocaleString()}</strong>–
            <strong>{endRow.toLocaleString()}</strong> of{" "}
            <strong>{page.total_rows.toLocaleString()}</strong> rows
            {hasAnyFilter && typeof unfilteredTotalRows === "number" && (
              <span> (of {unfilteredTotalRows.toLocaleString()})</span>
            )}{" "}
            ({columns.length} columns)
          </div>

          {sort && (
            <span
              className="badge row-flex"
              style={{
                gap: 5,
                fontSize: 11,
                border: "1px solid rgba(56, 189, 248, 0.45)",
                background: "rgba(56, 189, 248, 0.14)",
                color: "#38bdf8",
              }}
            >
              {sort.desc ? <ArrowDown size={11} /> : <ArrowUp size={11} />}
              <span>Sort:</span>
              <span className="mono">{sort.col}</span>
              <span>{sort.desc ? "↓" : "↑"}</span>
              {onSortChange && (
                <button
                  type="button"
                  onClick={() => onSortChange(null)}
                  title={`Clear sort on ${sort.col}`}
                  style={{
                    background: "none",
                    border: "none",
                    color: "inherit",
                    cursor: "pointer",
                    padding: 0,
                    display: "inline-flex",
                  }}
                >
                  <X size={12} />
                </button>
              )}
            </span>
          )}

          {effectiveFilters.map((f) => {
            const label = f.nullsOnly
              ? "is null/blank"
              : f.selectedValues && f.selectedValues.length > 0
                ? `${f.selectedValues.length} selected`
                : `contains "${f.val}"`;
            return (
              <span
                key={f.col}
                className="badge badge-warn row-flex"
                style={{ gap: 5, fontSize: 11 }}
              >
                <Filter size={11} />
                <span className="mono">{f.col}</span>
                <span>{label}</span>
                {onFiltersChange && (
                  <button
                    type="button"
                    onClick={() => clearHeaderFilter(f.col)}
                    title={`Clear filter on ${f.col}`}
                    style={{
                      background: "none",
                      border: "none",
                      color: "inherit",
                      cursor: "pointer",
                      padding: 0,
                      display: "inline-flex",
                    }}
                  >
                    <X size={12} />
                  </button>
                )}
              </span>
            );
          })}

          {effectiveFilters.length >= 2 && onFiltersChange && (
            <button
              type="button"
              className="btn btn-sm"
              style={{ fontSize: 11, padding: "2px 8px" }}
              onClick={() => onFiltersChange([])}
            >
              Clear All
            </button>
          )}

          {copiedCell ? (
            <span
              className="badge badge-ok row-flex"
              style={{ gap: 4, fontSize: 11 }}
            >
              <Check size={12} />
              Copied: <span className="mono">{copiedCell.preview}</span>
            </span>
          ) : (
            !hasAnyFilter && (
              <span className="muted" style={{ fontSize: 11 }}>
                Drag headers to reorder · Click{" "}
                {onFiltersChange ? "funnel to filter · " : ""}cell to copy ·
                Shift+Scroll horizontal
              </span>
            )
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

          {isReordered && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setColOrder(columns.map((_, idx) => idx))}
              title="Restore original column order"
            >
              <RotateCcw size={12} />
              Reset Order
            </button>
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
              {effectiveOrder.map((origIdx) => {
                const colName = columns[origIdx];
                const w = widthByOrigIdx[origIdx] ?? 140;
                const hdrKey = `hdr:${origIdx}`;
                const isCopied = copiedCell?.key === hdrKey;
                const isFlashed = flashedColIdx === origIdx;
                const isFilteredCol = effectiveFilters.some(
                  (f) => f.col.toLowerCase() === colName.toLowerCase()
                );
                const isSortedCol = Boolean(
                  sort && sort.col.toLowerCase() === colName.toLowerCase()
                );
                const isSortDesc = isSortedCol && Boolean(sort?.desc);
                const isDragging = dragColIdx === origIdx;
                const isDropTarget =
                  dropTargetIdx === origIdx &&
                  dragColIdx !== null &&
                  dragColIdx !== origIdx;

                const cycleSort = (e: React.MouseEvent) => {
                  e.stopPropagation();
                  if (!onSortChange) return;
                  if (!isSortedCol) {
                    onSortChange({ col: colName, desc: false });
                  } else if (!isSortDesc) {
                    onSortChange({ col: colName, desc: true });
                  } else {
                    onSortChange(null);
                  }
                };

                return (
                  <div
                    key={`${colName}-${origIdx}`}
                    ref={(el) => {
                      headerCellRefs.current[origIdx] = el;
                    }}
                    className="vtable-cell"
                    onMouseDown={(e) => startColDrag(origIdx, colName, e)}
                    onClick={() => {
                      if (justDraggedRef.current) return;
                      handleCopyText(colName, hdrKey);
                    }}
                    title={`${colName} (drag to reorder · click to copy)`}
                    style={{
                      flex: `0 0 ${w}px`,
                      width: w,
                      position: "relative",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 4,
                      cursor: isDragging ? "grabbing" : "grab",
                      userSelect: "none",
                      opacity: isDragging ? 0.5 : 1,
                      background:
                        isCopied || isFlashed
                          ? "rgba(56, 189, 248, 0.28)"
                          : isFilteredCol || isSortedCol
                            ? "rgba(56, 189, 248, 0.14)"
                            : undefined,
                      boxShadow: isDropTarget
                        ? "inset 3px 0 0 #38bdf8"
                        : isFlashed
                          ? "inset 0 -2px 0 #38bdf8"
                          : undefined,
                      transition: "background 0.2s ease",
                    }}
                  >
                    <GripVertical
                      size={12}
                      style={{ opacity: 0.45, flexShrink: 0 }}
                    />
                    <span
                      style={{
                        display: "block",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        flex: 1,
                        minWidth: 0,
                      }}
                    >
                      {colName}
                    </span>

                    {onSortChange && (
                      <button
                        type="button"
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={cycleSort}
                        title={
                          !isSortedCol
                            ? `Sort ${colName} ascending`
                            : !isSortDesc
                              ? `Sorted ${colName} ascending (click for descending)`
                              : `Sorted ${colName} descending (click to clear sort)`
                        }
                        style={{
                          background: isSortedCol
                            ? "rgba(56, 189, 248, 0.25)"
                            : "transparent",
                          border: "none",
                          borderRadius: 4,
                          color: isSortedCol ? "#38bdf8" : "var(--text-muted)",
                          cursor: "pointer",
                          padding: "2px 4px",
                          display: "inline-flex",
                          alignItems: "center",
                          flexShrink: 0,
                          opacity: isSortedCol ? 1 : 0.6,
                        }}
                      >
                        {!isSortedCol ? (
                          <ArrowUpDown size={11} />
                        ) : isSortDesc ? (
                          <ArrowDown size={11} />
                        ) : (
                          <ArrowUp size={11} />
                        )}
                      </button>
                    )}

                    {onFiltersChange && (
                      <button
                        type="button"
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => openColumnFilter(colName, e)}
                        title={
                          isFilteredCol
                            ? `Filtered on ${colName} (click to edit or clear)`
                            : `Filter ${colName}`
                        }
                        style={{
                          background: isFilteredCol
                            ? "rgba(56, 189, 248, 0.25)"
                            : "transparent",
                          border: "none",
                          borderRadius: 4,
                          color: isFilteredCol ? "#38bdf8" : "var(--text-muted)",
                          cursor: "pointer",
                          padding: "2px 4px",
                          marginRight: 4,
                          display: "inline-flex",
                          alignItems: "center",
                          flexShrink: 0,
                          opacity: isFilteredCol ? 1 : 0.65,
                        }}
                      >
                        <Filter size={11} />
                      </button>
                    )}

                    <div
                      onMouseDown={(e) => startResize(origIdx, e)}
                      onDoubleClick={(e) => resetColumnWidth(origIdx, e)}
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
                    {effectiveOrder.map((origIdx) => {
                      const val = row[origIdx] ?? "";
                      const w = widthByOrigIdx[origIdx] ?? 140;
                      const cellKey = `${vRow.index}:${origIdx}`;
                      const isCopied = copiedCell?.key === cellKey;
                      return (
                        <div
                          key={origIdx}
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

      {/* Floating In-Header Column Filter Popover with Distinct Values Checklist */}
      {filterPopover && onFiltersChange && (
        <div
          ref={popoverRef}
          style={{
            position: "fixed",
            top: filterPopover.top,
            left: filterPopover.left,
            width: 296,
            zIndex: 2000,
            background: "#0f172a",
            border: "1px solid var(--accent)",
            borderRadius: 10,
            padding: 12,
            boxShadow: "0 14px 36px rgba(0, 0, 0, 0.65)",
          }}
        >
          <div
            className="row-flex"
            style={{
              justifyContent: "space-between",
              marginBottom: 8,
            }}
          >
            <span
              className="mono"
              style={{
                fontSize: 12,
                fontWeight: 700,
                color: "#38bdf8",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={filterPopover.colName}
            >
              Filter: {filterPopover.colName}
            </span>
            <button
              type="button"
              onClick={() => setFilterPopover(null)}
              style={{
                background: "none",
                border: "none",
                color: "var(--text-muted)",
                cursor: "pointer",
                padding: 2,
                display: "inline-flex",
              }}
              aria-label="Close filter"
            >
              <X size={13} />
            </button>
          </div>

          <input
            ref={filterInputRef}
            className="input mono"
            style={{ width: "100%", marginBottom: 8, fontSize: 12 }}
            placeholder="Contains text / search values…"
            value={draftVal}
            disabled={draftNullsOnly}
            onChange={(e) => setDraftVal(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                applyHeaderFilter();
              }
            }}
          />

          <label
            className="row-flex"
            style={{ fontSize: 12, cursor: "pointer", gap: 6, marginBottom: 8 }}
          >
            <input
              type="checkbox"
              checked={draftNullsOnly}
              onChange={(e) => setDraftNullsOnly(e.target.checked)}
            />
            Null / Blank only
          </label>

          {onFetchDistinctValues && !draftNullsOnly && (
            <div
              style={{
                marginBottom: 10,
                border: "1px solid var(--border-subtle)",
                borderRadius: 6,
                background: "rgba(15, 23, 42, 0.55)",
                padding: 6,
              }}
            >
              <div
                className="row-flex"
                style={{
                  justifyContent: "space-between",
                  marginBottom: 4,
                  fontSize: 11,
                }}
              >
                <span className="muted">
                  {distinctData
                    ? `Distinct values (${distinctData.total_distinct.toLocaleString()})`
                    : "Distinct values"}
                  {draftSelected.length > 0 && ` · ${draftSelected.length} checked`}
                </span>
                <div className="row-flex" style={{ gap: 6 }}>
                  {distinctData && distinctData.values.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        const shown = distinctData.values.map((v) => v.value);
                        setDraftSelected((prev) =>
                          Array.from(new Set([...prev, ...shown]))
                        );
                      }}
                      style={{
                        background: "none",
                        border: "none",
                        color: "#38bdf8",
                        cursor: "pointer",
                        fontSize: 11,
                        padding: 0,
                      }}
                    >
                      Select shown
                    </button>
                  )}
                  {draftSelected.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setDraftSelected([])}
                      style={{
                        background: "none",
                        border: "none",
                        color: "var(--text-muted)",
                        cursor: "pointer",
                        fontSize: 11,
                        padding: 0,
                      }}
                    >
                      None
                    </button>
                  )}
                </div>
              </div>

              {distinctLoading ? (
                <div
                  className="muted"
                  style={{ fontSize: 11, padding: "10px 4px", textAlign: "center" }}
                >
                  Loading distinct values…
                </div>
              ) : distinctError ? (
                <div style={{ fontSize: 11, color: "#fda4af", padding: 4 }}>
                  {distinctError}
                </div>
              ) : distinctData && distinctData.values.length === 0 ? (
                <div
                  className="muted"
                  style={{ fontSize: 11, padding: "10px 4px", textAlign: "center" }}
                >
                  No matching values
                </div>
              ) : (
                <div
                  style={{
                    maxHeight: 168,
                    overflowY: "auto",
                    display: "flex",
                    flexDirection: "column",
                    gap: 2,
                  }}
                >
                  {distinctData?.values.map((entry) => {
                    const checked = draftSelected.includes(entry.value);
                    const displayLabel =
                      entry.value === "" ? "(blank)" : entry.value;
                    return (
                      <label
                        key={entry.value === "" ? "__BLANK__" : entry.value}
                        className="row-flex"
                        style={{
                          justifyContent: "space-between",
                          gap: 6,
                          fontSize: 11.5,
                          padding: "3px 4px",
                          borderRadius: 4,
                          cursor: "pointer",
                          background: checked
                            ? "rgba(56, 189, 248, 0.16)"
                            : "transparent",
                        }}
                      >
                        <span
                          className="row-flex"
                          style={{ gap: 6, minWidth: 0, flex: 1 }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleDistinctValue(entry.value)}
                          />
                          <span
                            className={`mono ${entry.value === "" ? "muted" : ""}`}
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                            title={displayLabel}
                          >
                            {displayLabel}
                          </span>
                        </span>
                        <span
                          className="muted mono"
                          style={{ fontSize: 10.5, flexShrink: 0 }}
                        >
                          {entry.count.toLocaleString()}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}

              {distinctData?.truncated && (
                <div
                  className="muted"
                  style={{
                    fontSize: 10.5,
                    marginTop: 4,
                    borderTop: "1px solid var(--border-subtle)",
                    paddingTop: 4,
                  }}
                >
                  Showing top {distinctData.values.length.toLocaleString()} of{" "}
                  {distinctData.total_distinct.toLocaleString()} distinct values —
                  type above to search
                </div>
              )}
            </div>
          )}

          <div
            className="row-flex"
            style={{ justifyContent: "space-between", gap: 6 }}
          >
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => clearHeaderFilter(filterPopover.colName)}
            >
              Clear
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={applyHeaderFilter}
            >
              Apply Filter
            </button>
          </div>
        </div>
      )}

      {dragGhost && (
        <div
          className="row-flex mono"
          style={{
            position: "fixed",
            left: dragGhost.x + 12,
            top: dragGhost.y - 16,
            pointerEvents: "none",
            zIndex: 2500,
            gap: 6,
            padding: "5px 10px",
            fontSize: 12,
            fontWeight: 600,
            color: "#e2e8f0",
            background: "#0f172a",
            border: "1px solid #38bdf8",
            borderRadius: 8,
            boxShadow: "0 10px 28px rgba(0, 0, 0, 0.55)",
            maxWidth: 260,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          <GripVertical size={12} color="#38bdf8" style={{ flexShrink: 0 }} />
          <span
            style={{
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {dragGhost.colName}
          </span>
        </div>
      )}
    </div>
  );
};
