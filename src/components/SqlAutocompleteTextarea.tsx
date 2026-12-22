import React, { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FolderCsvEntry } from "../types";

export interface SqlAutocompleteTextareaProps {
  textareaRef?: React.MutableRefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (next: string) => void;
  onRunShortcut?: () => void;
  primaryTableName?: string;
  primaryColumns?: string[];
  extraTables?: Array<{ name: string; columns: string[] }>;
  folderCsvs: FolderCsvEntry[];
  rows?: number;
  placeholder?: string;
}

interface SuggestionItem {
  label: string;
  insertText: string;
  kind: "COL" | "TABLE" | "KW" | "FN";
  meta?: string;
}

const SQL_KEYWORDS = [
  "SELECT",
  "FROM",
  "WHERE",
  "LEFT JOIN",
  "INNER JOIN",
  "RIGHT JOIN",
  "FULL OUTER JOIN",
  "ON",
  "AND",
  "OR",
  "NOT",
  "IS NULL",
  "IS NOT NULL",
  "IN",
  "LIKE",
  "BETWEEN",
  "GROUP BY",
  "ORDER BY",
  "HAVING",
  "LIMIT",
  "DISTINCT",
  "UNION",
  "UNION ALL",
  "INTERSECT",
  "EXCEPT",
  "ASC",
  "DESC",
  "AS",
  "CASE WHEN",
  "THEN",
  "ELSE",
  "END",
];

const SQL_FUNCTIONS = [
  { label: "COUNT(*)", insertText: "COUNT(*)" },
  { label: "COUNT()", insertText: "COUNT(" },
  { label: "SUM()", insertText: "SUM(" },
  { label: "AVG()", insertText: "AVG(" },
  { label: "MIN()", insertText: "MIN(" },
  { label: "MAX()", insertText: "MAX(" },
  { label: "TRIM()", insertText: "TRIM(" },
  { label: "LOWER()", insertText: "LOWER(" },
  { label: "UPPER()", insertText: "UPPER(" },
  { label: "COALESCE()", insertText: "COALESCE(" },
  { label: "NULLIF()", insertText: "NULLIF(" },
  { label: "SUBSTRING()", insertText: "SUBSTRING(" },
  { label: "STRPOS()", insertText: "STRPOS(" },
  { label: "CAST()", insertText: "CAST(" },
];

interface OracleSqlHint {
  id: string;
  oracle: string;
  polars: string;
  detect: RegExp;
  replaceRegex?: RegExp;
  replaceWith?: string;
}

const ORACLE_HINTS: OracleSqlHint[] = [
  {
    id: "minus",
    oracle: "MINUS",
    polars: "EXCEPT",
    detect: /\bMINUS\b/i,
    replaceRegex: /\bMINUS\b/gi,
    replaceWith: "EXCEPT",
  },
  {
    id: "nvl",
    oracle: "NVL(a, b)",
    polars: "COALESCE(a, b)",
    detect: /\bNVL\s*\(/i,
    replaceRegex: /\bNVL\s*\(/gi,
    replaceWith: "COALESCE(",
  },
  {
    id: "nvl2",
    oracle: "NVL2(x, a, b)",
    polars: "CASE WHEN x IS NOT NULL THEN a ELSE b END",
    detect: /\bNVL2\s*\(/i,
  },
  {
    id: "decode",
    oracle: "DECODE(x, ...)",
    polars: "CASE WHEN x = ... THEN ... ELSE ... END",
    detect: /\bDECODE\s*\(/i,
  },
  {
    id: "rownum",
    oracle: "ROWNUM <= N",
    polars: "LIMIT N",
    detect: /\bROWNUM\b/i,
  },
  {
    id: "plus_join",
    oracle: "(+) outer join",
    polars: "LEFT JOIN ... ON ...",
    detect: /\(\+\)/,
  },
  {
    id: "sysdate",
    oracle: "SYSDATE",
    polars: "CURRENT_DATE",
    detect: /\bSYSDATE\b/i,
    replaceRegex: /\bSYSDATE\b/gi,
    replaceWith: "CURRENT_DATE",
  },
  {
    id: "to_date",
    oracle: "TO_DATE(...)",
    polars: "CAST(col AS DATE) or STRPTIME(col, '%Y-%m-%d')",
    detect: /\bTO_DATE\s*\(/i,
  },
  {
    id: "to_char",
    oracle: "TO_CHAR(...)",
    polars: "CAST(col AS VARCHAR) or STRFTIME(col, ...)",
    detect: /\bTO_CHAR\s*\(/i,
  },
  {
    id: "to_number",
    oracle: "TO_NUMBER(...)",
    polars: "CAST(col AS DOUBLE)",
    detect: /\bTO_NUMBER\s*\(/i,
  },
  {
    id: "instr",
    oracle: "INSTR(s, sub)",
    polars: "STRPOS(s, sub)",
    detect: /\bINSTR\s*\(/i,
    replaceRegex: /\bINSTR\s*\(/gi,
    replaceWith: "STRPOS(",
  },
  {
    id: "substr",
    oracle: "SUBSTR(...)",
    polars: "SUBSTRING(...)",
    detect: /\bSUBSTR\s*\(/i,
    replaceRegex: /\bSUBSTR\s*\(/gi,
    replaceWith: "SUBSTRING(",
  },
  {
    id: "listagg",
    oracle: "LISTAGG(...)",
    polars: "STRING_AGG(col, ',')",
    detect: /\bLISTAGG\s*\(/i,
  },
  {
    id: "dual",
    oracle: "FROM DUAL",
    polars: "omit FROM DUAL (e.g. SELECT 1 + 1)",
    detect: /\bFROM\s+DUAL\b/i,
  },
];

function stripSqlStringsAndComments(sql: string): string {
  return sql
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/--[^\n]*/g, "");
}

function replaceOutsideSqlStrings(
  sql: string,
  pattern: RegExp,
  replacement: string
): string {
  // Split preserving single-quoted string literals so we never mutate string values
  const parts = sql.split(/('(?:''|[^'])*')/g);
  return parts
    .map((part, idx) =>
      idx % 2 === 1 ? part : part.replace(pattern, replacement)
    )
    .join("");
}

const SKIP_ALIAS_KEYWORDS = new Set([
  "WHERE",
  "ON",
  "LEFT",
  "RIGHT",
  "INNER",
  "OUTER",
  "FULL",
  "CROSS",
  "JOIN",
  "GROUP",
  "ORDER",
  "HAVING",
  "LIMIT",
  "UNION",
  "SET",
  "VALUES",
  "AND",
  "OR",
]);

function quoteSqlIdent(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
    ? name
    : `"${name.replace(/"/g, '""')}"`;
}

function extractAliases(sql: string): Map<string, string> {
  const map = new Map<string, string>();
  const re =
    /\b(?:FROM|JOIN)\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    const tbl = m[1] || m[2];
    const alias = m[3];
    if (!tbl) continue;
    map.set(tbl.toLowerCase(), tbl);
    if (alias && !SKIP_ALIAS_KEYWORDS.has(alias.toUpperCase())) {
      map.set(alias.toLowerCase(), tbl);
    }
  }
  return map;
}

function getCursorContext(sql: string, caret: number) {
  const before = sql.slice(0, caret);

  // Check qualified `qualifier.prefix` or `"Quoted Table".prefix`
  const dotMatch = before.match(
    /(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))\.([A-Za-z0-9_]*)$/
  );
  if (dotMatch) {
    const qualifier = dotMatch[1] || dotMatch[2];
    const prefix = dotMatch[3];
    return {
      mode: "qualified" as const,
      qualifier,
      prefix,
      replaceStart: caret - prefix.length,
    };
  }

  // Check current word at caret
  const wordMatch = before.match(/([A-Za-z_][A-Za-z0-9_]*)$/);
  const prefix = wordMatch ? wordMatch[1] : "";
  const replaceStart = caret - prefix.length;
  const beforeWord = before.slice(0, replaceStart).trimEnd();

  // Check if preceded by FROM or JOIN
  if (/\b(FROM|JOIN)$/i.test(beforeWord)) {
    return {
      mode: "table" as const,
      qualifier: null,
      prefix,
      replaceStart,
    };
  }

  return {
    mode: "general" as const,
    qualifier: null,
    prefix,
    replaceStart,
  };
}

export const SqlAutocompleteTextarea: React.FC<SqlAutocompleteTextareaProps> = ({
  textareaRef,
  value,
  onChange,
  onRunShortcut,
  primaryTableName,
  primaryColumns = [],
  extraTables = [],
  folderCsvs,
  rows = 5,
  placeholder,
}) => {
  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const [caret, setCaret] = useState<number>(0);
  const [open, setOpen] = useState<boolean>(false);
  const [manualOpen, setManualOpen] = useState<boolean>(false);
  const [highlightIdx, setHighlightIdx] = useState<number>(0);
  const [headersByStem, setHeadersByStem] = useState<Record<string, string[]>>(
    {}
  );
  const loadingStemsRef = useRef<Set<string>>(new Set());

  const setRefs = (el: HTMLTextAreaElement | null) => {
    internalRef.current = el;
    if (textareaRef) {
      textareaRef.current = el;
    }
  };

  const aliases = useMemo(() => extractAliases(value), [value]);
  const ctx = useMemo(() => getCursorContext(value, caret), [value, caret]);

  const csvByStemLower = useMemo(() => {
    const m = new Map<string, FolderCsvEntry>();
    for (const f of folderCsvs) {
      m.set(f.stem.toLowerCase(), f);
    }
    return m;
  }, [folderCsvs]);

  const extraTablesByLower = useMemo(() => {
    const m = new Map<string, { name: string; columns: string[] }>();
    for (const t of extraTables) {
      const trimmed = t.name.trim();
      if (trimmed) {
        m.set(trimmed.toLowerCase(), { name: trimmed, columns: t.columns });
      }
    }
    return m;
  }, [extraTables]);

  // Lazy-load headers for any CSV table referenced in the SQL (header-only read)
  useEffect(() => {
    const referencedTables = new Set<string>();
    for (const tbl of aliases.values()) {
      referencedTables.add(tbl.toLowerCase());
    }
    if (ctx.mode === "qualified" && ctx.qualifier) {
      const resolved = aliases.get(ctx.qualifier.toLowerCase()) ?? ctx.qualifier;
      referencedTables.add(resolved.toLowerCase());
    }

    const primaryLow = primaryTableName?.toLowerCase() ?? "";
    for (const stLow of referencedTables) {
      if (stLow === "data" || stLow === primaryLow) continue;
      if (extraTablesByLower.has(stLow)) continue;
      if (headersByStem[stLow] || loadingStemsRef.current.has(stLow)) continue;
      const entry = csvByStemLower.get(stLow);
      if (!entry) continue;
      loadingStemsRef.current.add(stLow);
      invoke<string[]>("get_csv_headers", { filePath: entry.path })
        .then((cols) => {
          setHeadersByStem((prev) => ({ ...prev, [stLow]: cols }));
        })
        .catch(() => {})
        .finally(() => {
          loadingStemsRef.current.delete(stLow);
        });
    }
  }, [
    aliases,
    ctx.mode,
    ctx.qualifier,
    csvByStemLower,
    extraTablesByLower,
    headersByStem,
    primaryTableName,
  ]);

  const suggestions: SuggestionItem[] = useMemo(() => {
    const q = ctx.prefix.toLowerCase();
    const items: SuggestionItem[] = [];
    const seen = new Set<string>();
    const pushUnique = (item: SuggestionItem) => {
      const k = `${item.kind}:${item.label.toLowerCase()}`;
      if (!seen.has(k)) {
        seen.add(k);
        items.push(item);
      }
    };

    if (ctx.mode === "table") {
      if (primaryTableName) {
        pushUnique({
          label: primaryTableName,
          insertText: quoteSqlIdent(primaryTableName),
          kind: "TABLE",
          meta: "current tab",
        });
        pushUnique({
          label: "data",
          insertText: "data",
          kind: "TABLE",
          meta: primaryTableName,
        });
      }
      for (const t of extraTables) {
        const trimmed = t.name.trim();
        if (!trimmed) continue;
        pushUnique({
          label: trimmed,
          insertText: quoteSqlIdent(trimmed),
          kind: "TABLE",
          meta: "open tab",
        });
      }
      for (const f of folderCsvs) {
        pushUnique({
          label: f.stem,
          insertText: quoteSqlIdent(f.stem),
          kind: "TABLE",
          meta: f.name,
        });
      }
    } else if (ctx.mode === "qualified" && ctx.qualifier) {
      const resolved = (
        aliases.get(ctx.qualifier.toLowerCase()) ?? ctx.qualifier
      ).toLowerCase();
      const primaryLow = primaryTableName?.toLowerCase() ?? "";
      const cols =
        resolved === "data" || (primaryLow && resolved === primaryLow)
          ? primaryColumns
          : extraTablesByLower.get(resolved)?.columns ??
            headersByStem[resolved] ??
            [];
      for (const c of cols) {
        pushUnique({
          label: c,
          insertText: quoteSqlIdent(c),
          kind: "COL",
          meta: resolved,
        });
      }
    } else {
      // General mode: primary CSV columns + referenced table columns + keywords & functions
      for (const c of primaryColumns) {
        pushUnique({
          label: c,
          insertText: quoteSqlIdent(c),
          kind: "COL",
          meta: primaryTableName || "data",
        });
      }
      const primaryLow = primaryTableName?.toLowerCase() ?? "";
      for (const tbl of new Set(aliases.values())) {
        const tl = tbl.toLowerCase();
        if (tl === "data" || tl === primaryLow) continue;
        const cols =
          extraTablesByLower.get(tl)?.columns ?? headersByStem[tl] ?? [];
        for (const c of cols) {
          pushUnique({
            label: c,
            insertText: quoteSqlIdent(c),
            kind: "COL",
            meta: tbl,
          });
        }
      }
      for (const fn of SQL_FUNCTIONS) {
        pushUnique({ label: fn.label, insertText: fn.insertText, kind: "FN" });
      }
      for (const kw of SQL_KEYWORDS) {
        pushUnique({ label: kw, insertText: kw, kind: "KW" });
      }
    }

    const filtered = q
      ? items.filter((it) => it.label.toLowerCase().includes(q))
      : items;

    // Sort: exact prefix matches first, then COL > TABLE > FN > KW
    const kindRank: Record<SuggestionItem["kind"], number> = {
      COL: 0,
      TABLE: 1,
      FN: 2,
      KW: 3,
    };
    filtered.sort((a, b) => {
      if (q) {
        const aPre = a.label.toLowerCase().startsWith(q) ? 0 : 1;
        const bPre = b.label.toLowerCase().startsWith(q) ? 0 : 1;
        if (aPre !== bPre) return aPre - bPre;
      }
      if (kindRank[a.kind] !== kindRank[b.kind]) {
        return kindRank[a.kind] - kindRank[b.kind];
      }
      return a.label.localeCompare(b.label);
    });

    return filtered.slice(0, 30);
  }, [
    ctx,
    primaryTableName,
    primaryColumns,
    extraTables,
    extraTablesByLower,
    folderCsvs,
    aliases,
    headersByStem,
  ]);

  const shouldShow =
    open &&
    suggestions.length > 0 &&
    (manualOpen ||
      ctx.mode === "qualified" ||
      ctx.mode === "table" ||
      ctx.prefix.length >= 1);

  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const usingKeyboardRef = useRef<boolean>(false);

  useEffect(() => {
    setHighlightIdx(0);
  }, [ctx.prefix, ctx.mode, ctx.qualifier, suggestions.length]);

  useEffect(() => {
    if (!shouldShow) return;
    const activeEl = itemRefs.current[highlightIdx];
    if (activeEl) {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [highlightIdx, shouldShow]);

  const applySuggestion = (item: SuggestionItem) => {
    const el = internalRef.current;
    const before = value.slice(0, ctx.replaceStart);
    const after = value.slice(caret);
    const next = before + item.insertText + after;
    const nextCaret = before.length + item.insertText.length;
    onChange(next);
    setCaret(nextCaret);
    setOpen(false);
    setManualOpen(false);
    requestAnimationFrame(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const matchedOracleHints = useMemo(() => {
    const cleaned = stripSqlStringsAndComments(value);
    if (!cleaned.trim()) return [];
    return ORACLE_HINTS.filter((h) => h.detect.test(cleaned));
  }, [value]);

  const firstReplaceableHint = useMemo(
    () => matchedOracleHints.find((h) => h.replaceRegex && h.replaceWith) ?? null,
    [matchedOracleHints]
  );

  const applyOracleHint = (hint: OracleSqlHint) => {
    if (!hint.replaceRegex || !hint.replaceWith) return;
    const el = internalRef.current;
    const prevCaret = el?.selectionStart ?? caret;
    const beforeReplaced = replaceOutsideSqlStrings(
      value.slice(0, prevCaret),
      hint.replaceRegex,
      hint.replaceWith
    );
    const next = replaceOutsideSqlStrings(
      value,
      hint.replaceRegex,
      hint.replaceWith
    );
    const nextCaret = beforeReplaced.length;
    onChange(next);
    setCaret(nextCaret);
    setOpen(false);
    setManualOpen(false);
    requestAnimationFrame(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      setOpen(false);
      onRunShortcut?.();
      return;
    }

    if (e.ctrlKey && e.code === "Space") {
      e.preventDefault();
      setCaret(e.currentTarget.selectionStart ?? value.length);
      setManualOpen(true);
      setOpen(true);
      return;
    }

    if (shouldShow) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        usingKeyboardRef.current = true;
        setHighlightIdx((prev) =>
          suggestions.length === 0 ? 0 : (prev + 1) % suggestions.length
        );
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        usingKeyboardRef.current = true;
        setHighlightIdx((prev) =>
          suggestions.length === 0
            ? 0
            : (prev - 1 + suggestions.length) % suggestions.length
        );
        return;
      }
      if (e.key === "Tab" || e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        const picked = suggestions[highlightIdx];
        if (picked) applySuggestion(picked);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        setManualOpen(false);
        return;
      }
    } else if (e.key === "Tab" && !e.shiftKey && firstReplaceableHint) {
      e.preventDefault();
      e.stopPropagation();
      applyOracleHint(firstReplaceableHint);
      return;
    }
  };

  const badgeColor: Record<SuggestionItem["kind"], string> = {
    COL: "#38bdf8",
    TABLE: "#22c55e",
    FN: "#f59e0b",
    KW: "#a78bfa",
  };

  return (
    <div>
      <div style={{ position: "relative" }}>
        <textarea
          ref={setRefs}
          className="textarea mono"
          spellCheck={false}
          rows={rows}
          value={value}
          onChange={(e) => {
            const nextVal = e.target.value;
            const nextPos = e.target.selectionStart ?? nextVal.length;
            onChange(nextVal);
            setCaret(nextPos);
            setManualOpen(false);
            const nextCtx = getCursorContext(nextVal, nextPos);
            setOpen(
              nextCtx.mode === "qualified" ||
                nextCtx.mode === "table" ||
                nextCtx.prefix.length >= 1
            );
          }}
          onClick={(e) => {
            setCaret(e.currentTarget.selectionStart ?? value.length);
          }}
          onKeyUp={(e) => {
            if (
              e.key !== "ArrowDown" &&
              e.key !== "ArrowUp" &&
              e.key !== "Enter" &&
              e.key !== "Tab" &&
              e.key !== "Escape"
            ) {
              setCaret(e.currentTarget.selectionStart ?? value.length);
            }
          }}
          onKeyDown={handleKeyDown}
          onBlur={() => {
            window.setTimeout(() => {
              setOpen(false);
              setManualOpen(false);
            }, 150);
          }}
          placeholder={placeholder}
        />

        {shouldShow && (
          <div
            onMouseMove={() => {
              usingKeyboardRef.current = false;
            }}
            style={{
              position: "absolute",
              left: 0,
              top: "calc(100% + 4px)",
              minWidth: 320,
              maxWidth: 460,
              maxHeight: 240,
              overflowY: "auto",
              zIndex: 1500,
              background: "#0f172a",
              border: "1px solid var(--accent)",
              borderRadius: 8,
              boxShadow: "0 12px 28px rgba(0, 0, 0, 0.6)",
            }}
          >
            <div
              className="row-flex muted"
              style={{
                position: "sticky",
                top: 0,
                zIndex: 1,
                justifyContent: "space-between",
                padding: "4px 10px",
                fontSize: 10,
                borderBottom: "1px solid var(--border)",
                background: "#162033",
              }}
            >
              <span>
                {ctx.mode === "qualified"
                  ? `Columns for ${ctx.qualifier}`
                  : ctx.mode === "table"
                    ? "Tables (Open Tabs & Working Folder)"
                    : "SQL Suggestions"}
              </span>
              <span>↑↓ · Tab/Enter to accept · Esc</span>
            </div>

            {suggestions.map((item, idx) => {
              const active = idx === highlightIdx;
              return (
                <button
                  key={`${item.kind}-${item.label}-${idx}`}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applySuggestion(item);
                  }}
                  onMouseEnter={() => {
                    if (!usingKeyboardRef.current) {
                      setHighlightIdx(idx);
                    }
                  }}
                  style={{
                    width: "100%",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    padding: "6px 10px",
                    border: "none",
                    borderLeft: active
                      ? "3px solid var(--accent)"
                      : "3px solid transparent",
                    borderBottom: "1px solid rgba(51, 65, 85, 0.3)",
                    background: active
                      ? "rgba(56, 189, 248, 0.24)"
                      : "transparent",
                    color: "var(--text)",
                    fontFamily: "var(--font-mono)",
                    fontSize: 12,
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                >
                  <span className="row-flex" style={{ gap: 8 }}>
                    <span
                      style={{
                        fontSize: 9,
                        fontWeight: 700,
                        padding: "1px 5px",
                        borderRadius: 4,
                        border: `1px solid ${badgeColor[item.kind]}`,
                        color: badgeColor[item.kind],
                        minWidth: 38,
                        textAlign: "center",
                      }}
                    >
                      {item.kind}
                    </span>
                    <span>{item.label}</span>
                  </span>
                  {item.meta && (
                    <span className="muted" style={{ fontSize: 11 }}>
                      {item.meta}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Oracle -> Polars SQL "Did you mean...?" helper */}
      {matchedOracleHints.length > 0 && (
        <div
          style={{
            marginTop: 6,
            padding: "7px 10px",
            borderRadius: 8,
            border: "1px solid rgba(245, 158, 11, 0.4)",
            background: "rgba(245, 158, 11, 0.08)",
            fontSize: 11.5,
            display: "flex",
            flexDirection: "column",
            gap: 5,
          }}
        >
          <div style={{ fontWeight: 600, color: "#fbbf24" }}>
            Did you mean? (Polars SQL equivalents for Oracle syntax
            {firstReplaceableHint ? " — press Tab to replace" : ""})
          </div>
          <div className="row-flex" style={{ flexWrap: "wrap", gap: 6 }}>
            {matchedOracleHints.map((h) => {
              const isTabTarget = firstReplaceableHint?.id === h.id;
              return (
                <span
                  key={h.id}
                  className="row-flex"
                  style={{
                    gap: 6,
                    padding: "3px 8px",
                    borderRadius: 6,
                    background: "rgba(15, 23, 42, 0.65)",
                    border: "1px solid rgba(245, 158, 11, 0.28)",
                  }}
                >
                  <span className="mono" style={{ color: "#fda4af" }}>
                    {h.oracle}
                  </span>
                  <span className="muted">→</span>
                  <span className="mono" style={{ color: "#4ade80" }}>
                    {h.polars}
                  </span>
                  {h.replaceRegex && h.replaceWith && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{
                        padding: "1px 7px",
                        fontSize: 10.5,
                        height: 20,
                        borderColor: "rgba(56, 189, 248, 0.45)",
                        color: "#38bdf8",
                      }}
                      onClick={() => applyOracleHint(h)}
                      title={`Replace ${h.oracle} with ${h.polars}${isTabTarget ? " (or press Tab)" : ""}`}
                    >
                      {isTabTarget ? "Replace (Tab)" : "Replace"}
                    </button>
                  )}
                </span>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
