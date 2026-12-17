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
  loaded: boolean;
  launchRequest: ExplorerSqlLaunchRequest | null;
  initialProfile: SingleCsvProfilePayload | null;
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
  const [combineOpen, setCombineOpen] = useState<boolean>(false);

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
        setActiveTabId(emptyTab.id);
        return prev.map((t) =>
          t.id === emptyTab.id
            ? {
                ...t,
                title: result.profile.file_name,
                loaded: true,
                initialProfile: result.profile,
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
          title: result.profile.file_name,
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
    setTabs((prev) =>
      prev.map((t) =>
        t.id === tabId && (t.title !== title || !t.loaded)
          ? { ...t, title, loaded: true }
          : t
      )
    );
  }, []);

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
          return (
            <div
              key={tab.id}
              onClick={() => setActiveTabId(tab.id)}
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
              title={tab.title}
            >
              <FileSpreadsheet
                size={13}
                color={isActive ? "#38bdf8" : "#94a3b8"}
                style={{ flexShrink: 0 }}
              />
              <span
                className="mono"
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {tab.title}
              </span>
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

      {/* Keep every open CSV tab mounted so switching tabs is instant with zero reload */}
      {tabs.map((tab) => (
        <div
          key={tab.id}
          style={{ display: tab.id === activeTabId ? "block" : "none" }}
        >
          <CsvExplorer
            folderPath={folderPath}
            folderCsvs={folderCsvs}
            launchRequest={tab.launchRequest}
            initialProfile={tab.initialProfile}
            onSaveAsRule={onSaveAsRule}
            onTitleChange={(title) => updateTabTitle(tab.id, title)}
          />
        </div>
      ))}

      <CombineCsvModal
        isOpen={combineOpen}
        folderCsvs={folderCsvs}
        onClose={() => setCombineOpen(false)}
        onCombined={handleCombinedResult}
      />
    </div>
  );
};
