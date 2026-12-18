import React, { useCallback, useEffect, useRef, useState } from "react";
import { FileSpreadsheet, Layers, Plus, X } from "lucide-react";
import { CombineCsvModal } from "../components/CombineCsvModal";
import {
  ConcatCsvResultPayload,
  ExplorerSqlLaunchRequest,
  FolderCsvEntry,
  SingleCsvProfilePayload,
} from "../types";
import { CsvExplorer } from "./CsvExplorer";

interface CsvExplorerTabsProps {
  folderPath: string | null;
  folderCsvs: FolderCsvEntry[];
  launchRequest?: ExplorerSqlLaunchRequest | null;
  onSaveAsRule?: (sql: string) => void;
}

interface ExplorerTabEntry {
  id: string;
  title: string;
  customTableName?: string;
  resultId?: string;
  columns?: string[];
  loaded: boolean;
  launchRequest: ExplorerSqlLaunchRequest | null;
  initialProfile: SingleCsvProfilePayload | null;
}

function normalizeTableKey(raw: string): string {
  return raw.trim().replace(/\.csv$/i, "").toLowerCase();
}

function makeUniqueTabTitle(
  desired: string,
  tabs: ExplorerTabEntry[],
  excludeTabId?: string
): string {
  const base = desired.trim();
  if (!base) return "tab";
  const hasCsvExt = /\.csv$/i.test(base);
  const stem = base.replace(/\.csv$/i, "");
  const taken = new Set(
    tabs
      .filter((t) => t.id !== excludeTabId)
      .map((t) => normalizeTableKey(t.customTableName || t.title))
  );
  if (!taken.has(stem.toLowerCase()) && stem.toLowerCase() !== "data") {
    return base;
  }
  let n = 2;
  while (taken.has(`${stem}_${n}`.toLowerCase())) {
    n++;
  }
  return hasCsvExt ? `${stem}_${n}.csv` : `${stem}_${n}`;
}

export const CsvExplorerTabs: React.FC<CsvExplorerTabsProps> = ({
  folderPath,
  folderCsvs,
  launchRequest = null,
  onSaveAsRule,
}) => {
  const nextIdRef = useRef<number>(2);
  const lastLaunchIdRef = useRef<number | null>(null);

  const [tabs, setTabs] = useState<ExplorerTabEntry[]>([
    {
      id: "csv-tab-1",
      title: "New CSV Tab",
      loaded: false,
      launchRequest: null,
      initialProfile: null,
    },
  ]);
  const [activeTabId, setActiveTabId] = useState<string>("csv-tab-1");
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState<string>("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [combineOpen, setCombineOpen] = useState<boolean>(false);

  const startRenameTab = (tab: ExplorerTabEntry, e: React.MouseEvent) => {
    e.stopPropagation();
    setRenameError(null);
    setActiveTabId(tab.id);
    setEditingTabId(tab.id);
    setEditingTitle(tab.title);
  };

  const commitRenameTab = () => {
    if (!editingTabId) return;
    const trimmed = editingTitle.trim();
    if (!trimmed) {
      setEditingTabId(null);
      return;
    }

    const desiredKey = normalizeTableKey(trimmed);
    if (!desiredKey) {
      setRenameError("Tab name cannot be empty.");
      setEditingTabId(null);
      return;
    }
    if (desiredKey === "data") {
      setRenameError(
        `Cannot rename tab to "${trimmed}" — "data" is reserved as the alias for the active tab in SQL queries.`
      );
      setEditingTabId(null);
      return;
    }
    const conflict = tabs.find(
      (t) =>
        t.id !== editingTabId &&
        normalizeTableKey(t.customTableName || t.title) === desiredKey
    );
    if (conflict) {
      setRenameError(
        `Cannot rename tab to "${trimmed}" — another open tab ("${conflict.title}") already uses that SQL table name.`
      );
      setEditingTabId(null);
      return;
    }

    setRenameError(null);
    setTabs((prev) =>
      prev.map((t) =>
        t.id === editingTabId
          ? {
              ...t,
              title: trimmed,
              customTableName: trimmed.replace(/\.csv$/i, ""),
            }
          : t
      )
    );
    setEditingTabId(null);
  };

  const cancelRenameTab = () => {
    setEditingTabId(null);
  };

  const createNewTab = (initialLaunch: ExplorerSqlLaunchRequest | null = null) => {
    const id = `csv-tab-${nextIdRef.current++}`;
    const entry: ExplorerTabEntry = {
      id,
      title: initialLaunch?.title || "New CSV Tab",
      loaded: Boolean(initialLaunch),
      launchRequest: initialLaunch,
      initialProfile: null,
    };
    setTabs((prev) => [...prev, entry]);
    setActiveTabId(id);
  };

  const handleCombinedResult = (result: ConcatCsvResultPayload) => {
    setTabs((prev) => {
      const emptyTab = prev.find((t) => !t.loaded);
      if (emptyTab) {
        const uniqueTitle = makeUniqueTabTitle(
          result.profile.file_name,
          prev,
          emptyTab.id
        );
        const deduped = uniqueTitle !== result.profile.file_name;
        setActiveTabId(emptyTab.id);
        return prev.map((t) =>
          t.id === emptyTab.id
            ? {
                ...t,
                title: uniqueTitle,
                customTableName: deduped
                  ? uniqueTitle.replace(/\.csv$/i, "")
                  : undefined,
                resultId: result.profile.result_id,
                columns: result.profile.columns,
                loaded: true,
                initialProfile: result.profile,
              }
            : t
        );
      }
      const id = `csv-tab-${nextIdRef.current++}`;
      const uniqueTitle = makeUniqueTabTitle(result.profile.file_name, prev);
      const deduped = uniqueTitle !== result.profile.file_name;
      setActiveTabId(id);
      return [
        ...prev,
        {
          id,
          title: uniqueTitle,
          customTableName: deduped
            ? uniqueTitle.replace(/\.csv$/i, "")
            : undefined,
          resultId: result.profile.result_id,
          columns: result.profile.columns,
          loaded: true,
          launchRequest: null,
          initialProfile: result.profile,
        },
      ];
    });
  };

  const closeTab = (tabId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setTabs((prev) => {
      if (prev.length <= 1) {
        const freshId = `csv-tab-${nextIdRef.current++}`;
        setActiveTabId(freshId);
        return [
          {
            id: freshId,
            title: "New CSV Tab",
            loaded: false,
            launchRequest: null,
            initialProfile: null,
          },
        ];
      }
      const idx = prev.findIndex((t) => t.id === tabId);
      const next = prev.filter((t) => t.id !== tabId);
      if (activeTabId === tabId) {
        const fallback = next[Math.max(0, idx - 1)] ?? next[0];
        setActiveTabId(fallback.id);
      }
      return next;
    });
  };

  const updateTabTitle = useCallback((tabId: string, title: string) => {
    setTabs((prev) => {
      const uniqueTitle = makeUniqueTabTitle(title, prev, tabId);
      const deduped = uniqueTitle !== title;
      return prev.map((t) =>
        t.id === tabId &&
        (t.title !== uniqueTitle ||
          !t.loaded ||
          (deduped
            ? t.customTableName !== uniqueTitle.replace(/\.csv$/i, "")
            : Boolean(t.customTableName)))
          ? {
              ...t,
              title: uniqueTitle,
              customTableName: deduped
                ? uniqueTitle.replace(/\.csv$/i, "")
                : undefined,
              loaded: true,
            }
          : t
      );
    });
  }, []);

  const updateTabProfile = useCallback(
    (tabId: string, resultId: string, columns: string[]) => {
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId && t.resultId !== resultId
            ? { ...t, resultId, columns, loaded: true }
            : t
        )
      );
    },
    []
  );

  // When "Open in CSV Explorer" is clicked from Pre-Check, reuse an empty tab or open a new tab
  useEffect(() => {
    if (!launchRequest || launchRequest.id === lastLaunchIdRef.current) return;
    lastLaunchIdRef.current = launchRequest.id;

    setTabs((prev) => {
      const emptyTab = prev.find((t) => !t.loaded);
      if (emptyTab) {
        setActiveTabId(emptyTab.id);
        return prev.map((t) =>
          t.id === emptyTab.id
            ? {
                ...t,
                title: launchRequest.title || t.title,
                loaded: true,
                launchRequest,
              }
            : t
        );
      }
      const id = `csv-tab-${nextIdRef.current++}`;
      setActiveTabId(id);
      return [
        ...prev,
        {
          id,
          title: launchRequest.title || "SQL Check",
          loaded: true,
          launchRequest,
          initialProfile: null,
        },
      ];
    });
  }, [launchRequest]);

  return (
    <div className="stack" style={{ gap: 10 }}>
      {/* Browser-style multi-CSV tab strip */}
      <div
        className="row-flex"
        style={{
          gap: 6,
          overflowX: "auto",
          paddingBottom: 4,
          borderBottom: "1px solid var(--border)",
          flexWrap: "nowrap",
        }}
      >
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          const isEditing = tab.id === editingTabId;
          return (
            <div
              key={tab.id}
              onClick={() => setActiveTabId(tab.id)}
              onDoubleClick={(e) => startRenameTab(tab, e)}
              role="tab"
              aria-selected={isActive}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 7,
                padding: "6px 10px 6px 12px",
                borderRadius: "8px 8px 0 0",
                border: `1px solid ${isActive ? "var(--accent)" : "var(--border-subtle)"}`,
                borderBottom: isActive
                  ? "2px solid var(--accent)"
                  : "1px solid var(--border-subtle)",
                background: isActive
                  ? "rgba(56, 189, 248, 0.14)"
                  : "var(--surface)",
                color: isActive ? "var(--text)" : "var(--text-muted)",
                cursor: "pointer",
                fontSize: 12,
                fontWeight: isActive ? 600 : 500,
                whiteSpace: "nowrap",
                flexShrink: 0,
                maxWidth: 260,
              }}
              title={`${tab.title} (double-click to rename)`}
            >
              <FileSpreadsheet
                size={13}
                color={isActive ? "#38bdf8" : "#94a3b8"}
                style={{ flexShrink: 0 }}
              />
              {isEditing ? (
                <input
                  className="input mono"
                  autoFocus
                  value={editingTitle}
                  onChange={(e) => setEditingTitle(e.target.value)}
                  onFocus={(e) => e.target.select()}
                  onBlur={commitRenameTab}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitRenameTab();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      cancelRenameTab();
                    }
                  }}
                  style={{
                    width: 140,
                    height: 22,
                    padding: "1px 6px",
                    fontSize: 12,
                    color: "var(--text)",
                    background: "var(--bg)",
                    borderColor: "var(--accent)",
                  }}
                />
              ) : (
                <span
                  className="mono"
                  style={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {tab.title}
                </span>
              )}
              <button
                type="button"
                onClick={(e) => closeTab(tab.id, e)}
                title={
                  tabs.length > 1 ? `Close ${tab.title}` : "Reset tab"
                }
                style={{
                  background: "none",
                  border: "none",
                  color: "var(--text-muted)",
                  cursor: "pointer",
                  padding: 2,
                  display: "inline-flex",
                  borderRadius: 4,
                  flexShrink: 0,
                }}
              >
                <X size={12} />
              </button>
            </div>
          );
        })}

        <button
          type="button"
          className="btn btn-sm"
          onClick={() => createNewTab(null)}
          style={{ flexShrink: 0, fontSize: 11, padding: "5px 10px" }}
          title="Open another CSV in a new tab"
        >
          <Plus size={13} />
          New Tab
        </button>

        <button
          type="button"
          className="btn btn-sm"
          onClick={() => setCombineOpen(true)}
          style={{
            flexShrink: 0,
            fontSize: 11,
            padding: "5px 10px",
            borderColor: "rgba(56, 189, 248, 0.45)",
            color: "#38bdf8",
          }}
          title="Append 2 or more CSV files with matching columns into one combined CSV"
        >
          <Layers size={13} />
          Combine CSVs
        </button>
      </div>

      {renameError && (
        <div
          className="alert alert-err row-flex"
          style={{
            justifyContent: "space-between",
            padding: "6px 12px",
            fontSize: 12,
            marginBottom: 0,
          }}
        >
          <span>{renameError}</span>
          <button
            type="button"
            onClick={() => setRenameError(null)}
            style={{
              background: "none",
              border: "none",
              color: "inherit",
              cursor: "pointer",
              padding: 2,
              display: "inline-flex",
            }}
            aria-label="Dismiss"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Keep every open CSV tab mounted so switching tabs is instant with zero reload */}
      {tabs.map((tab) => {
        const otherOpenTables = tabs
          .filter((other) => other.id !== tab.id && other.resultId)
          .map((other) => ({
            name: (other.customTableName || other.title).replace(/\.csv$/i, ""),
            result_id: other.resultId!,
            columns: other.columns ?? [],
          }));
        return (
          <div
            key={tab.id}
            style={{ display: tab.id === activeTabId ? "block" : "none" }}
          >
            <CsvExplorer
              folderPath={folderPath}
              folderCsvs={folderCsvs}
              launchRequest={tab.launchRequest}
              initialProfile={tab.initialProfile}
              externalTableName={tab.customTableName}
              otherOpenTables={otherOpenTables}
              onSaveAsRule={onSaveAsRule}
              onTitleChange={(title) => updateTabTitle(tab.id, title)}
              onProfileChange={(resultId, columns) =>
                updateTabProfile(tab.id, resultId, columns)
              }
            />
          </div>
        );
      })}

      <CombineCsvModal
        isOpen={combineOpen}
        folderCsvs={folderCsvs}
        onClose={() => setCombineOpen(false)}
        onCombined={handleCombinedResult}
      />
    </div>
  );
};
