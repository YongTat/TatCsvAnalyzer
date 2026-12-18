import React, { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowUpCircle,
  Code2,
  Copy,
  Database,
  FilePenLine,
  FileSearch,
  GitCompare,
  Layers,
  Minus,
  RefreshCw,
  ShieldCheck,
  Square,
  X,
} from "lucide-react";
import appLogo from "./assets/logo.png";
import { FileSetEditorModal } from "./components/FileSetEditorModal";
import { FileSetPromptModal } from "./components/FileSetPromptModal";
import { UpdateCheckModal } from "./components/UpdateCheckModal";
import { CsvCompare } from "./pages/CsvCompare";
import { CsvExplorerTabs } from "./pages/CsvExplorerTabs";
import { FileSetsAndPrecheck } from "./pages/FileSetsAndPrecheck";
import { JoinRunner } from "./pages/JoinRunner";
import { RuleEditor } from "./pages/RuleEditor";
import { RuleGenerator } from "./pages/RuleGenerator";
import {
  ActiveTab,
  ExplorerSqlLaunchRequest,
  FolderCsvEntry,
  PrecheckReport,
  PrecheckSnapshot,
  SessionContext,
  WorkspaceConfigPayload,
} from "./types";

function computeRulesSignature(workspace: WorkspaceConfigPayload | null): string {
  if (!workspace) return "";
  return JSON.stringify({
    file_sets: workspace.file_sets,
    join_rules: workspace.join_rules,
  });
}

function fileBaseName(path: string): string {
  const parts = path.split(/[/\\]/);
  return parts[parts.length - 1] || path;
}

const LAST_SESSION_STORAGE_PREFIX = "tat_csv_analyser_last_session_v2::";

function sessionStorageKey(configDir: string): string {
  return `${LAST_SESSION_STORAGE_PREFIX}${configDir.trim().toLowerCase()}`;
}

function emptySession(): SessionContext {
  return { active_file_set: null, folder_path: null, slot_files: {} };
}

function loadSavedSessionForConfig(
  configDir: string,
  validFileSets: Set<string>
): SessionContext {
  try {
    const raw = window.localStorage.getItem(sessionStorageKey(configDir));
    if (!raw) {
      return emptySession();
    }
    const parsed = JSON.parse(raw) as Partial<SessionContext>;
    const savedFs =
      typeof parsed.active_file_set === "string"
        ? parsed.active_file_set
        : null;
    return {
      active_file_set: savedFs && validFileSets.has(savedFs) ? savedFs : null,
      folder_path:
        typeof parsed.folder_path === "string" ? parsed.folder_path : null,
      slot_files:
        parsed.slot_files && typeof parsed.slot_files === "object"
          ? (parsed.slot_files as Record<string, string>)
          : {},
    };
  } catch {
    return emptySession();
  }
}

function saveSessionForConfig(
  configDir: string | null | undefined,
  next: SessionContext
): void {
  if (!configDir) return;
  try {
    window.localStorage.setItem(
      sessionStorageKey(configDir),
      JSON.stringify(next)
    );
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<ActiveTab>("precheck");
  const [workspace, setWorkspace] = useState<WorkspaceConfigPayload | null>(
    null
  );
  const [configError, setConfigError] = useState<string | null>(null);
  const [session, setSession] = useState<SessionContext>(emptySession);
  const [sessionHydratedConfigDir, setSessionHydratedConfigDir] = useState<
    string | null
  >(null);
  const [folderCsvs, setFolderCsvs] = useState<FolderCsvEntry[]>([]);
  const [promptOpen, setPromptOpen] = useState<boolean>(true);
  const [fileSetEditorOpen, setFileSetEditorOpen] = useState<boolean>(false);
  const [updateModalOpen, setUpdateModalOpen] = useState<boolean>(false);
  const [appVersion, setAppVersion] = useState<string>("v0.1.0");
  const [explorerLaunch, setExplorerLaunch] =
    useState<ExplorerSqlLaunchRequest | null>(null);
  const [generatorSqlSeed, setGeneratorSqlSeed] = useState<{
    id: number;
    sql: string;
  } | null>(null);

  useEffect(() => {
    invoke<string>("get_app_version")
      .then((v) => {
        if (v && v.trim()) setAppVersion(v.trim());
      })
      .catch(() => {});
  }, []);

  // Persisted Pre-Analysis state (survives tab switches)
  const [precheckSnapshot, setPrecheckSnapshot] =
    useState<PrecheckSnapshot | null>(null);
  const [precheckStaleReasons, setPrecheckStaleReasons] = useState<string[]>(
    []
  );
  const [precheckRunning, setPrecheckRunning] = useState<boolean>(false);
  const [precheckError, setPrecheckError] = useState<string | null>(null);

  const loadConfig = useCallback(async () => {
    setConfigError(null);
    try {
      const payload = await invoke<WorkspaceConfigPayload>(
        "load_workspace_config",
        { configDir: null }
      );
      setWorkspace(payload);
      if (payload.config_dir && payload.config_dir !== sessionHydratedConfigDir) {
        const validSets = new Set(Object.keys(payload.file_sets.file_sets));
        setSession(loadSavedSessionForConfig(payload.config_dir, validSets));
        setSessionHydratedConfigDir(payload.config_dir);
      }
    } catch (err) {
      setConfigError(String(err));
    }
  }, [sessionHydratedConfigDir]);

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

  const checkPrecheckStaleness = useCallback(async () => {
    if (!precheckSnapshot) {
      setPrecheckStaleReasons([]);
      return;
    }

    const reasons: string[] = [];

    if (session.active_file_set !== precheckSnapshot.activeFileSet) {
      reasons.push(
        `Active file set changed (${precheckSnapshot.activeFileSet} → ${session.active_file_set ?? "none"})`
      );
    }

    const currentSig = computeRulesSignature(workspace);
    if (currentSig && currentSig !== precheckSnapshot.rulesSignature) {
      reasons.push("Config / join rules were updated");
    }

    const currentSlotJson = JSON.stringify(session.slot_files);
    const prevSlotJson = JSON.stringify(precheckSnapshot.slotFiles);
    if (currentSlotJson !== prevSlotJson) {
      reasons.push("Assigned CSV slot files changed");
    }

    const trackedPaths = Array.from(
      new Set(
        Object.values(precheckSnapshot.slotFiles)
          .map((p) => p.trim())
          .filter((p) => p.length > 0)
      )
    );

    if (trackedPaths.length > 0) {
      try {
        const latest = await invoke<Record<string, string>>(
          "get_files_fingerprint",
          { paths: trackedPaths }
        );
        for (const p of trackedPaths) {
          const prevFp = precheckSnapshot.fileFingerprints[p];
          const currFp = latest[p];
          if (prevFp && currFp && prevFp !== currFp) {
            reasons.push(
              currFp === "missing"
                ? `File removed: ${fileBaseName(p)}`
                : `File modified on disk: ${fileBaseName(p)}`
            );
          }
        }
      } catch {
        // Ignore transient metadata check errors
      }
    }

    setPrecheckStaleReasons(reasons);
  }, [precheckSnapshot, session.active_file_set, session.slot_files, workspace]);

  // Re-check for file or config changes when returning to Pre-Check tab, updating config/session, or refocusing the window
  useEffect(() => {
    if (activeTab === "precheck" && precheckSnapshot) {
      checkPrecheckStaleness();
    }
  }, [activeTab, precheckSnapshot, workspace, session, checkPrecheckStaleness]);

  useEffect(() => {
    const onFocus = () => {
      if (precheckSnapshot) {
        checkPrecheckStaleness();
      }
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [precheckSnapshot, checkPrecheckStaleness]);

  const handleRunPrecheck = useCallback(async () => {
    if (!session.active_file_set) {
      setPromptOpen(true);
      return;
    }
    setPrecheckRunning(true);
    setPrecheckError(null);
    try {
      const assignedPaths = Array.from(
        new Set(
          Object.values(session.slot_files)
            .map((p) => p.trim())
            .filter((p) => p.length > 0)
        )
      );
      const [reports, fileFingerprints] = await Promise.all([
        invoke<PrecheckReport[]>("run_precheck", {
          configDir: workspace?.config_dir ?? null,
          activeFileSet: session.active_file_set,
          folderPath: session.folder_path ?? null,
          slotFileMap: session.slot_files,
        }),
        invoke<Record<string, string>>("get_files_fingerprint", {
          paths: assignedPaths,
        }),
      ]);

      setPrecheckSnapshot({
        reports,
        lastRunAt: new Date().toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        }),
        activeFileSet: session.active_file_set,
        slotFiles: { ...session.slot_files },
        fileFingerprints,
        rulesSignature: computeRulesSignature(workspace),
      });
      setPrecheckStaleReasons([]);
    } catch (err) {
      setPrecheckError(String(err));
    } finally {
      setPrecheckRunning(false);
    }
  }, [session.active_file_set, session.slot_files, workspace]);

  const [isMaximized, setIsMaximized] = useState<boolean>(false);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    try {
      const appWindow = getCurrentWindow();
      appWindow.isMaximized().then(setIsMaximized).catch(() => {});
      appWindow
        .onResized(() => {
          appWindow.isMaximized().then(setIsMaximized).catch(() => {});
        })
        .then((fn) => {
          unlisten = fn;
        })
        .catch(() => {});
    } catch {
      // Running in non-Tauri browser preview
    }
    return () => {
      unlisten?.();
    };
  }, []);

  const handleMinimize = () => {
    try {
      getCurrentWindow().minimize().catch(() => {});
    } catch {
      // Ignore outside Tauri
    }
  };

  const handleToggleMaximize = () => {
    try {
      const appWindow = getCurrentWindow();
      appWindow
        .toggleMaximize()
        .then(() => appWindow.isMaximized().then(setIsMaximized))
        .catch(() => {});
    } catch {
      // Ignore outside Tauri
    }
  };

  const handleCloseWindow = () => {
    try {
      getCurrentWindow().close().catch(() => {});
    } catch {
      // Ignore outside Tauri
    }
  };

  const isSessionConfigured = Boolean(
    session.active_file_set && session.folder_path
  );

  return (
    <div className="app-shell">
      <header className="top-nav" data-tauri-drag-region>
        <div
          className="brand"
          data-tauri-drag-region
          onDoubleClick={handleToggleMaximize}
        >
          <img
            src={appLogo}
            alt="TatCsvAnalyser logo"
            className="brand-logo"
            data-tauri-drag-region
            draggable={false}
          />
          <div data-tauri-drag-region>
            <h1 data-tauri-drag-region>TatCsvAnalyser</h1>
            <div className="brand-sub" data-tauri-drag-region>
              CSV Pre-Analysis &amp; Polars Workbench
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
            className={`nav-tab ${activeTab === "explorer" ? "active" : ""}`}
            onClick={() => setActiveTab("explorer")}
          >
            <FileSearch size={15} />
            CSV Explorer
          </button>
          <button
            className={`nav-tab ${activeTab === "compare" ? "active" : ""}`}
            onClick={() => setActiveTab("compare")}
          >
            <GitCompare size={15} />
            Compare CSVs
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

        <div className="top-nav-right" data-tauri-drag-region>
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
            <button
              className="btn btn-sm mono"
              style={{ fontSize: 11, padding: "4px 8px" }}
              onClick={() => setUpdateModalOpen(true)}
              title="Check for Updates (manual, opt-in)"
            >
              <ArrowUpCircle size={13} />
              {appVersion}
            </button>
          </div>

          <div className="window-controls" aria-label="Window controls">
            <button
              type="button"
              className="win-btn"
              onClick={handleMinimize}
              title="Minimize"
              aria-label="Minimize"
            >
              <Minus size={14} />
            </button>
            <button
              type="button"
              className="win-btn"
              onClick={handleToggleMaximize}
              title={isMaximized ? "Restore" : "Maximize"}
              aria-label={isMaximized ? "Restore" : "Maximize"}
            >
              {isMaximized ? <Copy size={12} /> : <Square size={12} />}
            </button>
            <button
              type="button"
              className="win-btn win-btn-close"
              onClick={handleCloseWindow}
              title="Close"
              aria-label="Close"
            >
              <X size={15} />
            </button>
          </div>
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
            snapshot={precheckSnapshot}
            staleReasons={precheckStaleReasons}
            running={precheckRunning}
            error={precheckError}
            onRunPrecheck={handleRunPrecheck}
            onCheckChanges={checkPrecheckStaleness}
            onOpenPrompt={() => setPromptOpen(true)}
            onOpenFileSetEditor={() => setFileSetEditorOpen(true)}
            onOpenInExplorer={(req) => {
              setExplorerLaunch(req);
              setActiveTab("explorer");
            }}
          />
        )}

        <div style={{ display: activeTab === "explorer" ? "block" : "none" }}>
          <CsvExplorerTabs
            folderPath={session.folder_path}
            folderCsvs={folderCsvs}
            launchRequest={explorerLaunch}
            onSaveAsRule={(sql) => {
              setGeneratorSqlSeed({ id: Date.now(), sql });
              setActiveTab("generator");
            }}
          />
        </div>

        <div style={{ display: activeTab === "compare" ? "block" : "none" }}>
          <CsvCompare
            folderPath={session.folder_path}
            folderCsvs={folderCsvs}
          />
        </div>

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
            activeFileSet={session.active_file_set}
            folderCsvs={folderCsvs}
            onConfigReload={loadConfig}
          />
        )}

        {activeTab === "generator" && (
          <RuleGenerator
            workspace={workspace}
            activeFileSet={session.active_file_set}
            folderCsvs={folderCsvs}
            onConfigReload={loadConfig}
            incomingSql={generatorSqlSeed}
          />
        )}
      </main>

      <FileSetPromptModal
        isOpen={promptOpen}
        canDismiss={
          isSessionConfigured ||
          activeTab === "explorer" ||
          activeTab === "compare" ||
          activeTab === "generator" ||
          activeTab === "editor"
        }
        configDir={workspace?.config_dir ?? null}
        configError={configError}
        fileSetsConfig={workspace?.file_sets ?? null}
        initialSession={session}
        onConfigReload={loadConfig}
        onConfirm={(nextSession) => {
          setSession(nextSession);
          saveSessionForConfig(workspace?.config_dir, nextSession);
          setPromptOpen(false);
        }}
        onClose={() => setPromptOpen(false)}
        onSkipToExplorer={() => {
          setPromptOpen(false);
          setActiveTab("explorer");
        }}
      />

      <FileSetEditorModal
        isOpen={fileSetEditorOpen}
        workspace={workspace}
        activeFileSet={session.active_file_set}
        folderCsvs={folderCsvs}
        onConfigReload={loadConfig}
        onClose={() => setFileSetEditorOpen(false)}
      />

      <UpdateCheckModal
        isOpen={updateModalOpen}
        currentVersion={appVersion}
        onClose={() => setUpdateModalOpen(false)}
      />
    </div>
  );
};

export default App;
