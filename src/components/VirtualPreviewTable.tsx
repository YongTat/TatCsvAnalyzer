import React, { useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { PreviewPage } from "../types";

interface VirtualPreviewTableProps {
  page: PreviewPage | null;
  loading: boolean;
  onPageChange: (nextOffset: number) => void;
  onLimitChange: (nextLimit: number) => void;
}

export const VirtualPreviewTable: React.FC<VirtualPreviewTableProps> = ({
  page,
  loading,
  onPageChange,
  onLimitChange,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const rows = page?.rows ?? [];
  const columns = page?.columns ?? [];

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 32,
    overscan: 12,
  });

  if (!page) {
    return (
      <div className="muted" style={{ padding: 20, textAlign: "center" }}>
        Run a join pipeline to preview paginated results here.
      </div>
    );
  }

  const startRow = page.total_rows === 0 ? 0 : page.offset + 1;
  const endRow = Math.min(page.offset + page.rows.length, page.total_rows);
  const canPrev = page.offset > 0 && !loading;
  const canNext = page.offset + page.limit < page.total_rows && !loading;

  return (
    <div>
      <div
        className="row-flex"
        style={{ justifyContent: "space-between", marginBottom: 10 }}
      >
        <div className="muted" style={{ fontSize: 12 }}>
          Showing <strong>{startRow.toLocaleString()}</strong>–
          <strong>{endRow.toLocaleString()}</strong> of{" "}
          <strong>{page.total_rows.toLocaleString()}</strong> rows (
          {columns.length} columns)
        </div>

        <div className="row-flex">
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
        <div ref={scrollRef} className="vtable-scroll">
          <div style={{ minWidth: `${Math.max(columns.length, 1) * 160}px` }}>
            <div className="vtable-header">
              {columns.map((colName) => (
                <div key={colName} className="vtable-cell" title={colName}>
                  {colName}
                </div>
              ))}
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
                    {row.map((val, cIdx) => (
                      <div key={cIdx} className="vtable-cell" title={val}>
                        {val === "" ? (
                          <span className="muted">null</span>
                        ) : (
                          val
                        )}
                      </div>
                    ))}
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
