import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Code2,
  FolderSync,
  Layers,
  Play,
  RefreshCw,
  Search,
  SlidersHorizontal,
  XCircle,
} from "lucide-react";
import {
  ExplorerSqlLaunchRequest,
  FolderCsvEntry,
  JoinRule,
  PrecheckReport,
  PrecheckSnapshot,
  SessionContext,
  WorkspaceConfigPayload,
} from "../types";

interface FileSetsAndPrecheckProps {
  workspace: WorkspaceConfigPayload | null;
  session: SessionContext;
  folderCsvs: FolderCsvEntry[];
  snapshot: PrecheckSnapshot | null;
  staleReasons: string[];
  running: boolean;
  error: string | null;
  onRunPrecheck: () => Promise<void>;
  onCheckChanges: () => Promise<void>;
  onOpenPrompt: () => void;
  onOpenFileSetEditor: () => void;
  onOpenInExplorer: (req: ExplorerSqlLaunchRequest) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function baseName(path: string): string {
  const parts = path.split(/[/\\]/);
  return parts[parts.length - 1] || path;
}

function reportSeverityRank(report: PrecheckReport): number {
  if (
    report.missing_left_columns.length > 0 ||
    report.missing_right_columns.length > 0
  ) {
    return 0; // Hard failure: missing columns first
  }
  if (!report.passed) {
    return 1; // Warnings / unmatched keys / duplicate keys next
  }
  return 2; // Passed last
}

function resolveSlotCsvPath(
  fileSet: string | undefined,
  slot: string | undefined,
  session: SessionContext,
  folderCsvs: FolderCsvEntry[]
): string | null {
  const sl = (slot ?? "").trim();
  if (!sl) return null;
  const fs = (fileSet ?? session.active_file_set ?? "").trim();
  if (fs) {
    const direct = session.slot_files[`${fs}.${sl}`];
    if (direct && direct.trim()) return direct.trim();
  }
  // Check any assigned slot ending with `.slot`
  const suffix = `.${sl.toLowerCase()}`;
  for (const [k, p] of Object.entries(session.slot_files)) {
    if (k.toLowerCase().endsWith(suffix) && p && p.trim()) {
      return p.trim();
    }
  }
  // Fall back to matching filename stem in Working Folder
  const match = folderCsvs.find(
    (f) => f.stem.toLowerCase() === sl.toLowerCase()
  );
  return match ? match.path : null;
}

function quoteSqlIdent(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
    ? name
    : `"${name.replace(/"/g, '""')}"`;
}

function buildSqlAndCsvForReport(
  report: PrecheckReport,
  workspace: WorkspaceConfigPayload | null,
  session: SessionContext,
  folderCsvs: FolderCsvEntry[]
): { csvPath: string; sql: string } | null {
  // 1. Slot / file schema check: "slot:<fs>.<slot>"
  if (report.rule_name.startsWith("slot:")) {
    const rest = report.rule_name.slice("slot:".length);
    const dotIdx = rest.indexOf(".");
    const fsName = dotIdx >= 0 ? rest.slice(0, dotIdx) : undefined;
    const slotName = dotIdx >= 0 ? rest.slice(dotIdx + 1) : rest;
    const csvPath = resolveSlotCsvPath(fsName, slotName, session, folderCsvs);
    if (!csvPath) return null;
    return {
      csvPath,
      sql: `SELECT *\nFROM ${quoteSqlIdent(slotName)}\nLIMIT 200`,
    };
  }

  // 2. Join or SQL check rule (supports single-table SQL checks, 2-table, or chained 3+ table rules)
  const rules = workspace?.join_rules ?? [];
  const rule = rules.find((r) => r.name === report.rule_name);
  if (!rule) return null;

  if (rule.sql_query && rule.sql_query.trim()) {
    const targetPath =
      resolveSlotCsvPath(
        rule.left.file_set,
        rule.left.slot,
        session,
        folderCsvs
      ) ?? folderCsvs[0]?.path;
    if (!targetPath) return null;
    return {
      csvPath: targetPath,
      sql: rule.sql_query.trim(),
    };
  }

  // Walk upstream `from_output` chain if present
  const chain: JoinRule[] = [rule];
  const visited = new Set<string>([rule.name]);
  let cursor = rule;
  while (cursor.left.from_output && cursor.left.from_output.trim()) {
    const outName = cursor.left.from_output.trim();
    const producer = rules.find(
      (r) => r.save_as && r.save_as.trim() === outName && !visited.has(r.name)
    );
    if (!producer) break;
    visited.add(producer.name);
    chain.unshift(producer);
    cursor = producer;
  }

  const baseRule = chain[0];
  const baseSlot = baseRule.left.slot?.trim() || "";
  const basePath = resolveSlotCsvPath(
    baseRule.left.file_set,
    baseSlot,
    session,
    folderCsvs
  );
  const rightSlot = rule.right.slot?.trim() || "";
  const rightPath = resolveSlotCsvPath(
    rule.right.file_set,
    rightSlot,
    session,
    folderCsvs
  );

  // If duplicate right keys only (and no unmatched left keys), inspect duplicates on the right table
  if (
    report.unmatched_left_key_count === 0 &&
    report.duplicate_right_key_count > 0 &&
    rightPath &&
    rightSlot &&
    rule.keys.length > 0
  ) {
    const rKeys = rule.keys.map((k) => quoteSqlIdent(k.right)).join(", ");
    return {
      csvPath: rightPath,
      sql: `-- Inspect duplicate keys in ${rightSlot} (from check: ${rule.name})\nSELECT ${rKeys}, COUNT(*) AS dup_count\nFROM ${quoteSqlIdent(rightSlot)}\nGROUP BY ${rKeys}\nHAVING COUNT(*) > 1\nORDER BY dup_count DESC\nLIMIT 200`,
    };
  }

  const primaryPath = basePath ?? rightPath;
  if (!primaryPath || !baseSlot) return null;

  const baseAlias = baseRule.left.alias?.trim() || "t1";
  const joinLines: string[] = [];
  let lastRightAlias = "t2";
  chain.forEach((step, idx) => {
    const rSlot = step.right.slot?.trim() || `table_${idx + 2}`;
    const rAlias = step.right.alias?.trim() || `t${idx + 2}`;
    lastRightAlias = rAlias;
    const jType = (step.join_type || "left").toUpperCase();
    const sqlJoin =
      jType === "INNER"
        ? "INNER JOIN"
        : jType === "RIGHT"
          ? "RIGHT JOIN"
          : jType === "FULL" || jType === "OUTER"
            ? "FULL OUTER JOIN"
            : "LEFT JOIN";
    const onClauses =
      step.keys.length > 0
        ? step.keys
            .map(
              (k) =>
                `${baseAlias}.${quoteSqlIdent(k.left)} = ${rAlias}.${quoteSqlIdent(k.right)}`
            )
            .join(" AND ")
        : "1 = 1";
    joinLines.push(
      `${sqlJoin} ${quoteSqlIdent(rSlot)} ${rAlias}\n  ON ${onClauses}`
    );
  });

  if (report.unmatched_left_key_count > 0 && rule.keys.length > 0) {
    const firstRightKey = quoteSqlIdent(rule.keys[0].right);
    return {
      csvPath: primaryPath,
      sql: `-- Unmatched left rows from check: ${rule.name}\nSELECT ${baseAlias}.*\nFROM ${quoteSqlIdent(baseSlot)} ${baseAlias}\n${joinLines.join("\n")}\nWHERE ${lastRightAlias}.${firstRightKey} IS NULL\nLIMIT 200`,
    };
  }

  return {
    csvPath: primaryPath,
    sql: `-- Query for check: ${rule.name}\nSELECT *\nFROM ${quoteSqlIdent(baseSlot)} ${baseAlias}\n${joinLines.join("\n")}\nLIMIT 200`,
  };
}

export const FileSetsAndPrecheck: React.FC<FileSetsAndPrecheckProps> = ({
  workspace,
  session,
  folderCsvs,
  snapshot,
  staleReasons,
  running,
  error,
  onRunPrecheck,
  onCheckChanges,
  onOpenPrompt,
  onOpenFileSetEditor,
  onOpenInExplorer,
}) => {
  const [failedOnly, setFailedOnly] = useState(false);
  const [groupMode, setGroupMode] = useState<"rule_group" | "left_table" | "flat">(
    "rule_group"
  );
  const [groupOpenOverrides, setGroupOpenOverrides] = useState<
    Record<string, boolean>
  >({});
  const [filesExpanded, setFilesExpanded] = useState(false);
  const [fileFilter, setFileFilter] = useState<"all" | "assigned" | "unassigned">(
    "all"
  );
  const [fileSearch, setFileSearch] = useState("");

  const ruleByName = useMemo(() => {
    const map = new Map<string, JoinRule>();
    for (const r of workspace?.join_rules ?? []) {
      map.set(r.name, r);
    }
    return map;
  }, [workspace?.join_rules]);

  const reports = snapshot?.reports ?? [];
  const sortedReports = useMemo(() => {
    const withIndex = reports.map((r, idx) => ({ r, idx }));
    withIndex.sort((a, b) => {
      const diff = reportSeverityRank(a.r) - reportSeverityRank(b.r);
      return diff !== 0 ? diff : a.idx - b.idx;
    });
    const ordered = withIndex.map((x) => x.r);
    return failedOnly ? ordered.filter((r) => !r.passed) : ordered;
  }, [reports, failedOnly]);

  const groupedReports = useMemo(() => {
    if (groupMode === "flat") {
      return [
        {
          name: "All Checks",
          items: sortedReports,
          failedCount: sortedReports.filter((r) => !r.passed).length,
        },
      ];
    }

    const groups = new Map<string, PrecheckReport[]>();
    for (const rep of sortedReports) {
      let gName: string;
      if (rep.rule_name.startsWith("slot:")) {
        gName = "File & Column Checks";
      } else {
        const rule = ruleByName.get(rep.rule_name);
        if (groupMode === "left_table") {
          gName =
            rule?.left.slot?.trim() ||
            rule?.left.from_output?.trim() ||
            "Join Rule Checks";
        } else {
          gName = rule?.group?.trim() || "Join Rule Checks";
        }
      }
      const list = groups.get(gName) ?? [];
      list.push(rep);
      groups.set(gName, list);
    }

    const result = Array.from(groups.entries()).map(([name, items]) => ({
      name,
      items,
      failedCount: items.filter((r) => !r.passed).length,
    }));

    // Float groups with failures to the top, then alphabetical (keeping File & Column Checks last if clean)
    result.sort((a, b) => {
      const aHasFail = a.failedCount > 0 ? 0 : 1;
      const bHasFail = b.failedCount > 0 ? 0 : 1;
      if (aHasFail !== bHasFail) return aHasFail - bHasFail;
      if (a.failedCount !== b.failedCount) return b.failedCount - a.failedCount;
      if (a.name === "File & Column Checks" && b.name !== "File & Column Checks")
        return 1;
      if (b.name === "File & Column Checks" && a.name !== "File & Column Checks")
        return -1;
      return a.name.localeCompare(b.name);
    });

    return result;
  }, [sortedReports, groupMode, ruleByName]);

  const isGroupExpanded = (groupName: string, grpFailedCount: number) => {
    if (groupName in groupOpenOverrides) {
      return groupOpenOverrides[groupName];
    }
    // Expand groups with failures by default; also expand if there's only 1 group
    return grpFailedCount > 0 || groupedReports.length <= 1;
  };

  const toggleGroup = (groupName: string, grpFailedCount: number) => {
    const currentlyOpen = isGroupExpanded(groupName, grpFailedCount);
    setGroupOpenOverrides((prev) => ({ ...prev, [groupName]: !currentlyOpen }));
  };

  const setAllGroupsExpanded = (open: boolean) => {
    const next: Record<string, boolean> = {};
    for (const g of groupedReports) {
      next[g.name] = open;
    }
    setGroupOpenOverrides(next);
  };

  const failedCount = useMemo(
    () => reports.filter((r) => !r.passed).length,
    [reports]
  );

  const assignedEntries = useMemo(
    () =>
      Object.entries(session.slot_files).filter(
        ([, path]) => path && path.trim().length > 0
      ),
    [session.slot_files]
  );

  // Build one unified list of folder CSVs + any external assigned CSVs (no duplicates, no repeated folder paths)
  const unifiedFiles = useMemo(() => {
    const slotsByPath = new Map<string, string[]>();
    for (const [slotKey, p] of assignedEntries) {
      const norm = p.toLowerCase();
      const existing = slotsByPath.get(norm) ?? [];
      existing.push(slotKey);
      slotsByPath.set(norm, existing);
    }

    const seenPaths = new Set<string>();
    const items: Array<{
      name: string;
      path: string;
      sizeBytes?: number;
      slots: string[];
    }> = [];

    for (const f of folderCsvs) {
      const norm = f.path.toLowerCase();
      seenPaths.add(norm);
      items.push({
        name: f.name,
        path: f.path,
        sizeBytes: f.size_bytes,
        slots: slotsByPath.get(norm) ?? [],
      });
    }

    for (const [slotKey, p] of assignedEntries) {
      const norm = p.toLowerCase();
      if (!seenPaths.has(norm)) {
        seenPaths.add(norm);
        items.push({
          name: baseName(p),
          path: p,
          slots: [slotKey],
        });
      }
    }

    return items;
  }, [folderCsvs, assignedEntries]);

  const filteredFiles = useMemo(() => {
    const q = fileSearch.trim().toLowerCase();
    return unifiedFiles.filter((f) => {
      if (fileFilter === "assigned" && f.slots.length === 0) return false;
      if (fileFilter === "unassigned" && f.slots.length > 0) return false;
      if (!q) return true;
      return (
        f.name.toLowerCase().includes(q) ||
        f.slots.some((s) => s.toLowerCase().includes(q))
      );
    });
  }, [unifiedFiles, fileFilter, fileSearch]);

  const assignedFileCount = unifiedFiles.filter((f) => f.slots.length > 0).length;

  return (
    <div>
      {/* Compact Workspace Header Card */}
      <div className="card" style={{ padding: "14px 18px" }}>
        <div
          className="row-flex"
          style={{ justifyContent: "space-between", gap: 12 }}
        >
          <div className="row-flex" style={{ gap: 14 }}>
            <div>
              <div className="field-label" style={{ marginBottom: 2 }}>
                File Set
              </div>
              <div style={{ fontSize: 15, fontWeight: 700 }}>
                {session.active_file_set ?? "Not selected"}
              </div>
            </div>

            <div
              style={{
                width: 1,
                height: 30,
                background: "var(--border)",
              }}
            />

            <div>
              <div className="field-label" style={{ marginBottom: 2 }}>
                Working Folder
              </div>
              <div
                className="mono"
                style={{
                  maxWidth: 440,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
                title={session.folder_path ?? undefined}
              >
                {session.folder_path ?? "Not selected"}
              </div>
            </div>

            <button
              className="btn btn-sm"
              onClick={() => setFilesExpanded((prev) => !prev)}
              title="Toggle unified list of workspace CSV files"
            >
              {assignedFileCount > 0
                ? `${assignedFileCount} assigned / ${unifiedFiles.length} CSVs`
                : `${unifiedFiles.length} CSVs in folder`}
              {filesExpanded ? (
                <ChevronUp size={13} />
              ) : (
                <ChevronDown size={13} />
              )}
            </button>
          </div>

          <div className="row-flex">
            <button
              className="btn btn-sm"
              onClick={onOpenFileSetEditor}
              title="Create, edit, or delete File Sets and their CSV slots"
            >
              <SlidersHorizontal size={14} />
              Edit File Sets
            </button>
            <button className="btn btn-sm" onClick={onOpenPrompt}>
              <FolderSync size={14} />
              Change File Set / Folder
            </button>
            <button
              className="btn btn-primary"
              onClick={onRunPrecheck}
              disabled={running || !session.active_file_set}
            >
              <Play size={15} />
              {running
                ? "Running Pre-Check..."
                : snapshot
                  ? "Re-run Pre-Analysis Check"
                  : "Run Pre-Analysis Check"}
            </button>
          </div>
        </div>

        {/* Collapsible Unified File Drawer (hidden by default so reports sit at top) */}
        {filesExpanded && (
          <div
            style={{
              marginTop: 12,
              paddingTop: 12,
              borderTop: "1px solid var(--border-subtle)",
            }}
          >
            <div
              className="row-flex"
              style={{ justifyContent: "space-between", marginBottom: 8 }}
            >
              <div className="row-flex" style={{ gap: 6 }}>
                <button
                  className={`btn btn-sm ${fileFilter === "all" ? "btn-primary" : ""}`}
                  onClick={() => setFileFilter("all")}
                >
                  All ({unifiedFiles.length})
                </button>
                <button
                  className={`btn btn-sm ${fileFilter === "assigned" ? "btn-primary" : ""}`}
                  onClick={() => setFileFilter("assigned")}
                >
                  Assigned ({assignedFileCount})
                </button>
                <button
                  className={`btn btn-sm ${fileFilter === "unassigned" ? "btn-primary" : ""}`}
                  onClick={() => setFileFilter("unassigned")}
                >
                  Unassigned ({unifiedFiles.length - assignedFileCount})
                </button>
              </div>
              <div className="row-flex" style={{ gap: 6, flexWrap: "nowrap" }}>
                <Search size={13} className="muted" />
                <input
                  className="input"
                  style={{ width: 220, padding: "4px 8px", fontSize: 12 }}
                  value={fileSearch}
                  onChange={(e) => setFileSearch(e.target.value)}
                  placeholder="Filter CSV or slot name..."
                />
              </div>
            </div>

            <div
              style={{
                maxHeight: 200,
                overflowY: "auto",
                display: "flex",
                flexWrap: "wrap",
                gap: 6,
                padding: 8,
                background: "var(--bg)",
                border: "1px solid var(--border)",
                borderRadius: 8,
              }}
            >
              {filteredFiles.length === 0 ? (
                <span className="muted" style={{ fontSize: 12 }}>
                  No matching CSV files.
                </span>
              ) : (
                filteredFiles.map((f) => {
                  const isAssigned = f.slots.length > 0;
                  return (
                    <div
                      key={f.path}
                      className="chip"
                      title={
                        isAssigned
                          ? `${f.slots.join(", ")} → ${f.path}`
                          : f.path
                      }
                      style={
                        isAssigned
                          ? {
                              border: "1px solid rgba(34, 197, 94, 0.45)",
                              background: "rgba(34, 197, 94, 0.12)",
                            }
                          : undefined
                      }
                    >
                      {f.name}
                      {f.sizeBytes !== undefined && (
                        <span className="muted">
                          {" "}
                          ({formatBytes(f.sizeBytes)})
                        </span>
                      )}
                      {isAssigned && (
                        <span
                          style={{
                            marginLeft: 6,
                            color: "var(--success)",
                            fontWeight: 600,
                          }}
                        >
                          {f.slots.map((s) => s.split(".").pop()).join(", ")}
                        </span>
                      )}
                    </div>
                  );
                })
              )}
            </div>
            <div className="muted" style={{ fontSize: 11, marginTop: 6 }}>
              Config directory:{" "}
              <span className="mono">
                {workspace?.config_dir ?? "Not loaded"}
              </span>{" "}
              · Unassigned CSVs in the working folder still auto-resolve by
              filename.
            </div>
          </div>
        )}
      </div>

      {error && <div className="alert alert-err">{error}</div>}

      {snapshot && staleReasons.length > 0 && (
        <div className="alert alert-warn">
          <div
            className="row-flex"
            style={{ justifyContent: "space-between", marginBottom: 6 }}
          >
            <div className="row-flex" style={{ fontWeight: 600 }}>
              <AlertTriangle size={15} />
              Changes detected since last run ({snapshot.lastRunAt}) — re-run
              recommended
            </div>
            <button
              className="btn btn-sm btn-primary"
              disabled={running}
              onClick={onRunPrecheck}
            >
              <Play size={12} /> Re-run Now
            </button>
          </div>
          {staleReasons.map((reason, idx) => (
            <div key={idx} style={{ fontSize: 12 }}>
              • {reason}
            </div>
          ))}
        </div>
      )}

      <div className="card">
        <div className="card-header" style={{ flexWrap: "wrap", gap: 10 }}>
          <div className="row-flex">
            <h2 className="card-title">Pre-Analysis Reports</h2>
            {snapshot && (
              <span
                className={`badge ${staleReasons.length > 0 ? "badge-warn" : "badge-ok"}`}
              >
                <Clock size={11} />
                Last run: {snapshot.lastRunAt}
                {staleReasons.length === 0 ? " · Files unchanged" : " · Stale"}
              </span>
            )}
          </div>
          <div className="row-flex" style={{ flexWrap: "wrap", gap: 8 }}>
            {reports.length > 0 && (
              <>
                <label className="row-flex muted" style={{ fontSize: 12, gap: 5 }}>
                  <Layers size={12} />
                  Group by:
                  <select
                    className="select"
                    style={{ width: 125, fontSize: 12, padding: "4px 8px" }}
                    value={groupMode}
                    onChange={(e) => {
                      setGroupMode(
                        e.target.value as "rule_group" | "left_table" | "flat"
                      );
                      setGroupOpenOverrides({});
                    }}
                  >
                    <option value="rule_group">Rule Group</option>
                    <option value="left_table">Left Table</option>
                    <option value="flat">None (Flat)</option>
                  </select>
                </label>

                {groupMode !== "flat" && groupedReports.length > 1 && (
                  <div className="row-flex" style={{ gap: 4 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ fontSize: 11, padding: "3px 7px" }}
                      onClick={() => setAllGroupsExpanded(true)}
                    >
                      Expand All
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ fontSize: 11, padding: "3px 7px" }}
                      onClick={() => setAllGroupsExpanded(false)}
                    >
                      Collapse All
                    </button>
                  </div>
                )}

                <label
                  className="row-flex"
                  style={{ fontSize: 12, gap: 5, cursor: "pointer" }}
                >
                  <input
                    type="checkbox"
                    checked={failedOnly}
                    onChange={(e) => setFailedOnly(e.target.checked)}
                  />
                  Failed only ({failedCount})
                </label>
              </>
            )}
            {snapshot && (
              <button
                className="btn btn-sm"
                onClick={onCheckChanges}
                title="Check if any assigned CSV files changed on disk"
              >
                <RefreshCw size={12} /> Check File Changes
              </button>
            )}
            {reports.length > 0 && (
              <span className="muted" style={{ fontSize: 12 }}>
                {reports.length - failedCount} passed · {failedCount} failed
              </span>
            )}
          </div>
        </div>

        {reports.length === 0 ? (
          <div className="muted" style={{ padding: "12px 0" }}>
            Click &quot;Run Pre-Analysis Check&quot; to inspect CSV headers,
            verify required columns, and scan for unmatched left keys and
            duplicate right keys via Polars.
          </div>
        ) : sortedReports.length === 0 ? (
          <div className="muted" style={{ padding: "12px 0" }}>
            All {reports.length} checks passed! Uncheck &quot;Failed only&quot;
            to view passing checks.
          </div>
        ) : (
          <div className="stack" style={{ gap: 10 }}>
            {groupedReports.map((grp) => {
              const expanded =
                groupMode === "flat"
                  ? true
                  : isGroupExpanded(grp.name, grp.failedCount);
              const passedInGrp = grp.items.length - grp.failedCount;
              return (
                <div
                  key={grp.name}
                  style={{
                    border:
                      groupMode === "flat"
                        ? "none"
                        : "1px solid var(--border-subtle)",
                    borderRadius: 10,
                    overflow: "hidden",
                    background:
                      groupMode === "flat"
                        ? "transparent"
                        : "rgba(15, 23, 42, 0.35)",
                  }}
                >
                  {groupMode !== "flat" && (
                    <button
                      type="button"
                      onClick={() => toggleGroup(grp.name, grp.failedCount)}
                      style={{
                        width: "100%",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 10,
                        padding: "10px 14px",
                        border: "none",
                        borderBottom: expanded
                          ? "1px solid var(--border-subtle)"
                          : "none",
                        background:
                          grp.failedCount > 0
                            ? "rgba(245, 158, 11, 0.08)"
                            : "rgba(30, 41, 59, 0.55)",
                        color: "var(--text)",
                        cursor: "pointer",
                        textAlign: "left",
                      }}
                    >
                      <div className="row-flex" style={{ gap: 8 }}>
                        {expanded ? (
                          <ChevronUp size={15} color="#94a3b8" />
                        ) : (
                          <ChevronDown size={15} color="#94a3b8" />
                        )}
                        <span style={{ fontWeight: 700, fontSize: 13 }}>
                          {grp.name}
                        </span>
                        <span className="muted" style={{ fontSize: 12 }}>
                          ({grp.items.length}{" "}
                          {grp.items.length === 1 ? "check" : "checks"})
                        </span>
                      </div>

                      <div className="row-flex" style={{ gap: 6 }}>
                        {grp.failedCount > 0 ? (
                          <span className="badge badge-warn">
                            <AlertTriangle size={11} /> {grp.failedCount} failed
                            {passedInGrp > 0 ? ` · ${passedInGrp} passed` : ""}
                          </span>
                        ) : (
                          <span className="badge badge-ok">
                            <CheckCircle2 size={11} /> All {grp.items.length}{" "}
                            passed
                          </span>
                        )}
                      </div>
                    </button>
                  )}

                  {expanded && (
                    <div
                      style={{
                        padding: groupMode === "flat" ? 0 : "10px 12px 2px",
                      }}
                    >
                      {grp.items.map((report) => {
                        const launch = buildSqlAndCsvForReport(
                          report,
                          workspace,
                          session,
                          folderCsvs
                        );
                        return (
                          <div key={report.rule_name} className="report-card">
                            <div
                              className="row-flex"
                              style={{
                                justifyContent: "space-between",
                                marginBottom: 8,
                                flexWrap: "wrap",
                                gap: 8,
                              }}
                            >
                              <div className="row-flex" style={{ gap: 8 }}>
                                <div
                                  className="mono"
                                  style={{ fontWeight: 700, fontSize: 13 }}
                                >
                                  {report.rule_name}
                                </div>
                                {ruleByName.get(report.rule_name)?.group &&
                                  groupMode !== "rule_group" && (
                                    <span className="chip">
                                      {ruleByName.get(report.rule_name)?.group}
                                    </span>
                                  )}
                              </div>

                              <div className="row-flex" style={{ gap: 8 }}>
                                {launch && (
                                  <button
                                    type="button"
                                    className="btn btn-sm"
                                    style={{
                                      fontSize: 11,
                                      padding: "3px 9px",
                                      borderColor: "rgba(56, 189, 248, 0.45)",
                                      color: "#38bdf8",
                                    }}
                                    onClick={() =>
                                      onOpenInExplorer({
                                        id: Date.now(),
                                        csvPath: launch.csvPath,
                                        sql: launch.sql,
                                        title: report.rule_name,
                                      })
                                    }
                                    title="Open in CSV Explorer and run the SQL query for this check"
                                  >
                                    <Code2 size={12} />
                                    Open in CSV Explorer
                                  </button>
                                )}

                                {report.passed ? (
                                  <span className="badge badge-ok">
                                    <CheckCircle2 size={12} /> Passed
                                  </span>
                                ) : report.missing_left_columns.length > 0 ||
                                  report.missing_right_columns.length > 0 ? (
                                  <span className="badge badge-err">
                                    <XCircle size={12} /> Missing Columns
                                  </span>
                                ) : (
                                  <span className="badge badge-warn">
                                    <AlertTriangle size={12} /> Warnings Found
                                  </span>
                                )}
                              </div>
                            </div>

                            {report.missing_left_columns.length > 0 && (
                              <div style={{ marginBottom: 6 }}>
                                <span className="badge badge-err">
                                  Missing Left Columns
                                </span>
                                <div className="chip-list">
                                  {report.missing_left_columns.map((c) => (
                                    <span key={c} className="chip">
                                      {c}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            )}

                            {report.missing_right_columns.length > 0 && (
                              <div style={{ marginBottom: 6 }}>
                                <span className="badge badge-err">
                                  Missing Right Columns
                                </span>
                                <div className="chip-list">
                                  {report.missing_right_columns.map((c) => (
                                    <span key={c} className="chip">
                                      {c}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            )}

                            {!report.rule_name.startsWith("slot:") &&
                              (report.sql_row_count != null ? (
                                <div
                                  className="row-flex"
                                  style={{ marginTop: 6, fontSize: 12, gap: 14 }}
                                >
                                  <div>
                                    SQL Result Rows:{" "}
                                    <strong
                                      style={{
                                        color: report.passed
                                          ? "var(--success)"
                                          : "var(--warn)",
                                      }}
                                    >
                                      {report.sql_row_count.toLocaleString()}
                                    </strong>
                                  </div>
                                  {report.pass_condition_summary && (
                                    <span className="muted">
                                      ({report.pass_condition_summary})
                                    </span>
                                  )}
                                </div>
                              ) : (
                                <div
                                  className="row-flex"
                                  style={{ marginTop: 6, fontSize: 12 }}
                                >
                                  <div>
                                    Unmatched Left Keys:{" "}
                                    <strong
                                      style={{
                                        color:
                                          report.unmatched_left_key_count > 0
                                            ? "var(--warn)"
                                            : "var(--success)",
                                      }}
                                    >
                                      {report.unmatched_left_key_count.toLocaleString()}
                                    </strong>
                                  </div>
                                  <div>
                                    Duplicate Right Key Groups:{" "}
                                    <strong
                                      style={{
                                        color:
                                          report.duplicate_right_key_count > 0
                                            ? "var(--warn)"
                                            : "var(--success)",
                                      }}
                                    >
                                      {report.duplicate_right_key_count.toLocaleString()}
                                    </strong>
                                  </div>
                                  {report.pass_condition_summary && (
                                    <span className="muted">
                                      ({report.pass_condition_summary})
                                    </span>
                                  )}
                                </div>
                              ))}

                            {report.sample_unmatched_keys.length > 0 && (
                              <div style={{ marginTop: 8 }}>
                                <div className="muted" style={{ fontSize: 11 }}>
                                  {report.sql_row_count != null
                                    ? `Sample Failing Rows (${report.sample_unmatched_keys.length}):`
                                    : `Sample Unmatched Left Keys (${report.sample_unmatched_keys.length}):`}
                                </div>
                                <div className="chip-list">
                                  {report.sample_unmatched_keys.map((k, idx) => (
                                    <span key={`${k}-${idx}`} className="chip">
                                      {k}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            )}

                            {report.warnings.length > 0 && (
                              <div style={{ marginTop: 8 }}>
                                {report.warnings.map((w, idx) => (
                                  <div
                                    key={idx}
                                    className="muted"
                                    style={{
                                      fontSize: 12,
                                      color: "var(--warn)",
                                    }}
                                  >
                                    • {w}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
