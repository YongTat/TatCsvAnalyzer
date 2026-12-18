import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Search, X } from "lucide-react";

export interface SearchableOption {
  value: string;
  label: string;
  meta?: string;
}

interface SearchableSelectProps {
  options: SearchableOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  disabled?: boolean;
  emptyMessage?: string;
}

export const SearchableSelect: React.FC<SearchableSelectProps> = ({
  options,
  value,
  onChange,
  placeholder = "-- Select --",
  searchPlaceholder = "Search file name...",
  disabled = false,
  emptyMessage = "No matching files",
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [menuRect, setMenuRect] = useState<{
    top: number;
    left: number;
    width: number;
    openUp: boolean;
  } | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const usingKeyboardRef = useRef<boolean>(false);

  const selectedOption = useMemo(
    () => options.find((o) => o.value === value) ?? null,
    [options, value]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        (o.meta && o.meta.toLowerCase().includes(q))
    );
  }, [options, query]);

  useEffect(() => {
    setHighlightIdx(0);
  }, [query, open]);

  useEffect(() => {
    if (!open) return;
    const activeEl = optionRefs.current[highlightIdx];
    if (activeEl) {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [highlightIdx, open]);

  const computePosition = () => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUp = spaceBelow < 280 && rect.top > spaceBelow;
    setMenuRect({
      top: openUp ? rect.top - 4 : rect.bottom + 4,
      left: rect.left,
      width: Math.max(rect.width, 260),
      openUp,
    });
  };

  useEffect(() => {
    if (!open) return;
    computePosition();
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);

    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const handleReposition = () => computePosition();

    document.addEventListener("mousedown", handleClickOutside);
    window.addEventListener("resize", handleReposition);
    window.addEventListener("scroll", handleReposition, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("mousedown", handleClickOutside);
      window.removeEventListener("resize", handleReposition);
      window.removeEventListener("scroll", handleReposition, true);
    };
  }, [open]);

  const selectOption = (opt: SearchableOption) => {
    onChange(opt.value);
    setOpen(false);
    setQuery("");
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      usingKeyboardRef.current = true;
      setHighlightIdx((prev) =>
        filtered.length === 0 ? 0 : (prev + 1) % filtered.length
      );
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      usingKeyboardRef.current = true;
      setHighlightIdx((prev) =>
        filtered.length === 0
          ? 0
          : (prev - 1 + filtered.length) % filtered.length
      );
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (filtered[highlightIdx]) {
        selectOption(filtered[highlightIdx]);
      }
    }
  };

  return (
    <div style={{ position: "relative", width: "100%" }}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className="select mono"
        onClick={() => {
          if (!disabled) {
            setQuery("");
            setOpen((prev) => !prev);
          }
        }}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          textAlign: "left",
          cursor: disabled ? "not-allowed" : "pointer",
          backgroundImage: "none",
          paddingRight: 10,
        }}
      >
        <span
          style={{
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            color: selectedOption ? "var(--text)" : "var(--muted)",
          }}
        >
          {selectedOption
            ? selectedOption.meta
              ? `${selectedOption.label} (${selectedOption.meta})`
              : selectedOption.label
            : placeholder}
        </span>
        <ChevronDown
          size={14}
          style={{
            flexShrink: 0,
            color: "var(--muted)",
            transform: open ? "rotate(180deg)" : undefined,
            transition: "transform 0.15s ease",
          }}
        />
      </button>

      {open && menuRect && (
        <div
          ref={menuRef}
          style={{
            position: "fixed",
            top: menuRect.openUp ? undefined : menuRect.top,
            bottom: menuRect.openUp
              ? window.innerHeight - menuRect.top
              : undefined,
            left: menuRect.left,
            width: menuRect.width,
            zIndex: 2000,
            background: "#0f172a",
            border: "1px solid var(--accent)",
            borderRadius: 8,
            boxShadow: "0 12px 32px rgba(0, 0, 0, 0.55)",
            overflow: "hidden",
          }}
        >
          {/* Search box */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: "8px 10px",
              borderBottom: "1px solid var(--border)",
              background: "rgba(30, 41, 59, 0.7)",
            }}
          >
            <Search size={13} color="#38bdf8" style={{ flexShrink: 0 }} />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={searchPlaceholder}
              style={{
                flex: 1,
                background: "transparent",
                border: "none",
                outline: "none",
                color: "var(--text)",
                fontSize: 12,
                fontFamily: "var(--font-mono)",
              }}
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus();
                }}
                style={{
                  background: "none",
                  border: "none",
                  color: "var(--muted)",
                  cursor: "pointer",
                  padding: 0,
                  display: "inline-flex",
                }}
                title="Clear search"
              >
                <X size={13} />
              </button>
            )}
          </div>

          {/* Options list */}
          <div
            onMouseMove={() => {
              usingKeyboardRef.current = false;
            }}
            style={{ maxHeight: 250, overflowY: "auto" }}
          >
            {filtered.length === 0 ? (
              <div
                className="muted"
                style={{ padding: "12px 10px", fontSize: 12, textAlign: "center" }}
              >
                {emptyMessage}
              </div>
            ) : (
              filtered.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isHighlighted = idx === highlightIdx;
                return (
                  <button
                    key={opt.value}
                    ref={(el) => {
                      optionRefs.current[idx] = el;
                    }}
                    type="button"
                    onMouseEnter={() => {
                      if (!usingKeyboardRef.current) {
                        setHighlightIdx(idx);
                      }
                    }}
                    onClick={() => selectOption(opt)}
                    style={{
                      width: "100%",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      padding: "7px 10px",
                      border: "none",
                      borderLeft: isHighlighted
                        ? "3px solid var(--accent)"
                        : "3px solid transparent",
                      borderBottom: "1px solid rgba(51, 65, 85, 0.35)",
                      background: isHighlighted
                        ? "rgba(56, 189, 248, 0.22)"
                        : isSelected
                          ? "rgba(56, 189, 248, 0.08)"
                          : "transparent",
                      color: isSelected ? "#38bdf8" : "var(--text)",
                      fontFamily: "var(--font-mono)",
                      fontSize: 12,
                      textAlign: "left",
                      cursor: "pointer",
                    }}
                  >
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 6,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {isSelected && (
                        <Check size={12} color="#38bdf8" style={{ flexShrink: 0 }} />
                      )}
                      {opt.label}
                    </span>
                    {opt.meta && (
                      <span
                        className="muted"
                        style={{ fontSize: 11, flexShrink: 0 }}
                      >
                        {opt.meta}
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>

          {/* Footer count when filtering */}
          {query.trim() && (
            <div
              className="muted"
              style={{
                padding: "4px 10px",
                fontSize: 11,
                borderTop: "1px solid var(--border)",
                background: "rgba(30, 41, 59, 0.5)",
              }}
            >
              Showing {filtered.length} of {options.length}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
