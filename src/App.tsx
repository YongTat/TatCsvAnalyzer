import React, { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Code2,
  Database,
  FilePenLine,
  Layers,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { FileSetPromptModal } from "./components/FileSetPromptModal";
import { FileSetsAndPrecheck } from "./pages/FileSetsAndPrecheck";
import { JoinRunner } from "./pages/JoinRunner";
import { RuleEditor } from "./pages/RuleEditor";
import { RuleGenerator } from "./pages/RuleGenerator";
import {
  ActiveTab,
  FolderCsvEntry,
  SessionContext,
  WorkspaceConfigPayload,
} from "./types";

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<ActiveTab>("precheck");
  const [workspace, setWorkspace] = useState<WorkspaceConfigPayload | null>(
    null
  );
  const [configError, setConfigError] = useState<string | null>(null);
  const [session, setSession] = useState<SessionContext>({
    active_file_set: null,
    folder_path: null,
    slot_files: {},
  });
  const [folderCsvs, setFolderCsvs] = useState<FolderCsvEntry[]>([]);
  const [promptOpen, setPromptOpen] = useState<boolean>(true);

  const loadConfig = useCallback(async () => {
    setConfigError(null);
    try {
      const payload = await invoke<WorkspaceConfigPayload>(
        "load_workspace_config",
        { configDir: null }
      );
      setWorkspace(payload);
    } catch (err) {
      setConfigError(String(err));
    }
  }, []);

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  useEffect(() => {
    const folder = session.folder_path?.trim();
    if (!folder) {
      setFolderCsvs([]);
      return;
    }
    let cancelled = false;
    invoke<FolderCsvEntry[]>("list_folder_csvs", { folderPath: folder })
      .then((list) => {
        if (!cancelled) setFolderCsvs(list);
      })
      .catch(() => {
        if (!cancelled) setFolderCsvs([]);
      });
    return () => {
      cancelled = true;
    };
  }, [session.folder_path]);

  const isSessionConfigured = Boolean(
    session.active_file_set && session.folder_path
  );

  return (
    <div className="app-shell">
      <header className="top-nav">
        <div className="brand">
          <div className="brand-badge">TAT</div>
          <div>
            <h1>TatCsvAnalyser</h1>
            <div className="brand-sub">
              Local-First CSV Pre-Analysis &amp; Polars Join Workbench
            </div>
          </div>
        </div>

        <nav className="nav-tabs" aria-label="Main navigation">
          <button
            className={`nav-tab ${activeTab === "precheck" ? "active" : ""}`}
            onClick={() => setActiveTab("precheck")}
          >
            <ShieldCheck size={15} />
            File Sets &amp; Pre-Check
          </button>
          <button
            className={`nav-tab ${activeTab === "runner" ? "active" : ""}`}
            onClick={() => setActiveTab("runner")}
          >
            <Layers size={15} />
            Join Runner
          </button>
          <button
            className={`nav-tab ${activeTab === "editor" ? "active" : ""}`}
            onClick={() => setActiveTab("editor")}
          >
            <FilePenLine size={15} />
            Rule Editor
          </button>
          <button
            className={`nav-tab ${activeTab === "generator" ? "active" : ""}`}
            onClick={() => setActiveTab("generator")}
          >
            <Code2 size={15} />
            SQL Rule Generator
          </button>
        </nav>

        <div className="session-pill">
          <button
            className="btn btn-sm"
            onClick={() => setPromptOpen(true)}
            title="Change active file set and working folder"
          >
            <Database size={13} />
            {session.active_file_set
              ? `Set: ${session.active_file_set}`
              : "Select File Set"}
          </button>
          <button
            className="btn btn-sm"
            onClick={loadConfig}
            title="Reload external config/*.json"
          >
            <RefreshCw size={13} />
          </button>
        </div>
      </header>

      <main className="main-content">
        {configError && (
          <div className="alert alert-err">
            Failed to load external config/: {configError}
          </div>
        )}

        {workspace && workspace.warnings.length > 0 && (
          <div className="alert alert-warn">
            {workspace.warnings.map((w, idx) => (
              <div key={idx}>{w}</div>
            ))}
          </div>
        )}

        {activeTab === "precheck" && (
          <FileSetsAndPrecheck
            workspace={workspace}
            session={session}
            folderCsvs={folderCsvs}
            onOpenPrompt={() => setPromptOpen(true)}
          />
        )}

        {activeTab === "runner" && (
          <JoinRunner
            workspace={workspace}
            session={session}
            onOpenPrompt={() => setPromptOpen(true)}
          />
        )}

        {activeTab === "editor" && (
          <RuleEditor
            workspace={workspace}
            folderCsvs={folderCsvs}
            onConfigReload={loadConfig}
          />
        )}

        {activeTab === "generator" && (
          <RuleGenerator
            workspace={workspace}
            folderCsvs={folderCsvs}
            onConfigReload={loadConfig}
          />
        )}
      </main>

      <FileSetPromptModal
        isOpen={promptOpen}
        canDismiss={
          isSessionConfigured ||
          activeTab === "generator" ||
          activeTab === "editor"
        }
        fileSetsConfig={workspace?.file_sets ?? null}
        initialSession={session}
        onConfirm={(nextSession) => {
          setSession(nextSession);
          setPromptOpen(false);
        }}
        onClose={() => setPromptOpen(false)}
      />
    </div>
  );
};

export default App;
