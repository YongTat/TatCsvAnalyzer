import React, { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  FileSpreadsheet,
  FolderOpen,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  X,
} from "lucide-react";
import {
  FileSetsConfig,
  FolderCsvEntry,
  SessionContext,
  SlotSpec,
} from "../types";

interface FileSetPromptModalProps {
  isOpen: boolean;
  canDismiss: boolean;
  configDir: string | null;
  configError: string | null;
  fileSetsConfig: FileSetsConfig | null;
  initialSession: SessionContext;
  onConfigReload: () => Promise<void>;
  onConfirm: (session: SessionContext) => void;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const FileSetPromptModal: React.FC<FileSetPromptModalProps> = ({
  isOpen,
  canDismiss,
  configDir,
  configError,
  fileSetsConfig,
  initialSession,
  onConfigReload,
  onConfirm,
  onClose,
}) => {
  const fileSetNames = useMemo(
    () => (fileSetsConfig ? Object.keys(fileSetsConfig.file_sets) : []),
    [fileSetsConfig]
  );

  const [selectedFileSet, setSelectedFileSet] = useState<string>(
    initialSession.active_file_set ?? fileSetNames[0] ?? ""
  );
  const [folderPath, setFolderPath] = useState<string>(
    initialSession.folder_path ?? ""
  );
  const [slotFiles, setSlotFiles] = useState<Record<string, string>>(
    initialSession.slot_files ?? {}
  );
  const [folderCsvs, setFolderCsvs] = useState<FolderCsvEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  // Inline "+ New File Set" creator state
  const [creatingFileSet, setCreatingFileSet] = useState<boolean>(false);
  const [newFsName, setNewFsName] = useState<string>("");
  const [newFsDesc, setNewFsDesc] = useState<string>("");
  const [csvFilter, setCsvFilter] = useState<string>("");
  const [checkedStems, setCheckedStems] = useState<string[]>([]);
  const [manualSlots, setManualSlots] = useState<string>("");
  const [savingFs, setSavingFs] = useState<boolean>(false);

  useEffect(() => {
    if (!isOpen) return;
    const trimmed = folderPath.trim();
    if (!trimmed) {
      setFolderCsvs([]);
      return;
    }
    let cancelled = false;
    invoke<FolderCsvEntry[]>("list_folder_csvs", { folderPath: trimmed })
      .then((list) => {
        if (!cancelled) setFolderCsvs(list);
      })
      .catch(() => {
        if (!cancelled) setFolderCsvs([]);
      });
    return () => {
      cancelled = true;
    };
  }, [folderPath, isOpen]);

  const filteredFolderCsvs = useMemo(() => {
    const q = csvFilter.trim().toLowerCase();
    if (!q) return folderCsvs;
    return folderCsvs.filter((f) => f.name.toLowerCase().includes(q));
  }, [folderCsvs, csvFilter]);

  if (!isOpen) return null;

  const activeSetName =
    selectedFileSet && fileSetNames.includes(selectedFileSet)
      ? selectedFileSet
      : fileSetNames[0] ?? "";
  const activeSetSpec =
    fileSetsConfig && activeSetName
      ? fileSetsConfig.file_sets[activeSetName]
      : undefined;

  const otherSetNames = fileSetNames.filter((n) => n !== activeSetName);

  const handleBrowseFolder = async () => {
    try {
      const picked = await open({
        directory: true,
        multiple: false,
        defaultPath: folderPath || undefined,
        title: "Select Working Folder for CSV Files",
      });
      if (typeof picked === "string") {
        setFolderPath(picked);
        setError(null);
      }
    } catch (err) {
      setError(`Folder picker unavailable: ${String(err)}`);
    }
  };

  const handleBrowseSlotFile = async (fileSet: string, slot: string) => {
    try {
      const picked = await open({
        directory: false,
        multiple: false,
        defaultPath: folderPath || undefined,
        filters: [{ name: "CSV Files", extensions: ["csv", "CSV"] }],
        title: `Select CSV for ${fileSet}.${slot}`,
      });
      if (typeof picked === "string") {
        setSlotFiles((prev) => ({
          ...prev,
          [`${fileSet}.${slot}`]: picked,
        }));
        setError(null);
      }
    } catch (err) {
      setError(`File picker unavailable: ${String(err)}`);
    }
  };

  const toggleCheckedStem = (stem: string) => {
    setCheckedStems((prev) =>
      prev.includes(stem) ? prev.filter((s) => s !== stem) : [...prev, stem]
    );
  };

  const handleCreateFileSet = async () => {
    const fsName = newFsName.trim();
    if (!fsName) {
      setError("Enter a name for the new File Set.");
      return;
    }

    const extraSlots = manualSlots
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const allSlotNames = Array.from(new Set([...checkedStems, ...extraSlots]));
    if (allSlotNames.length === 0) {
      setError(
        "Check at least one CSV from the folder or enter a slot name to create the File Set."
      );
      return;
    }

    const slotsPayload: Record<string, SlotSpec> = {};
    for (const slot of allSlotNames) {
      slotsPayload[slot] = { required_columns: [] };
    }

    setSavingFs(true);
    setError(null);
    setInfoMsg(null);
    try {
      await invoke("upsert_file_set", {
        configDir,
        fileSetName: fsName,
        description: newFsDesc.trim(),
        slots: slotsPayload,
      });
      await onConfigReload();

      // Auto-select the newly created file set and pre-bind checked folder CSVs
      setSelectedFileSet(fsName);
      const nextBindings: Record<string, string> = {};
      for (const stem of checkedStems) {
        const match = folderCsvs.find((f) => f.stem === stem);
        if (match) {
          nextBindings[`${fsName}.${stem}`] = match.path;
        }
      }
      setSlotFiles((prev) => ({ ...prev, ...nextBindings }));
      setCreatingFileSet(false);
      setNewFsName("");
      setNewFsDesc("");
      setCheckedStems([]);
      setManualSlots("");
      setCsvFilter("");
      setInfoMsg(
        `Created file set '${fsName}' with ${allSlotNames.length} slot(s) in config/file_sets.json.`
      );
    } catch (err) {
      setError(String(err));
    } finally {
      setSavingFs(false);
    }
  };

  const handleConfirm = () => {
    if (!activeSetName) {
      setError("Please select or create an active File Set before proceeding.");
      return;
    }
    if (!folderPath.trim()) {
      setError("Please select or enter a working folder path.");
      return;
    }
    const assignedCount = Object.values(slotFiles).filter(
      (v) => v && v.trim().length > 0
    ).length;
    if (assignedCount === 0 && folderCsvs.length === 0) {
      setError(
        "No CSV files found in the selected folder. Pick a folder containing CSVs or assign at least one CSV file."
      );
      return;
    }

    onConfirm({
      active_file_set: activeSetName,
      folder_path: folderPath.trim(),
      slot_files: slotFiles,
    });
  };

  const renderSlotRow = (
    fsName: string,
    slotName: string,
    requiredColumns: string[],
    showFsPrefix: boolean
  ) => {
    const key = `${fsName}.${slotName}`;
    const currentPath = slotFiles[key] ?? "";
    const matchingFolderCsv = folderCsvs.find((c) => c.path === currentPath);

    return (
      <div key={key} className="slot-row">
        <div>
          <div className="mono" style={{ fontWeight: 600 }}>
            {showFsPrefix ? `${fsName}.${slotName}` : slotName}
          </div>
          <div className="muted" style={{ fontSize: 11 }}>
            Cols: {requiredColumns.join(", ") || "any"}
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          {folderCsvs.length > 0 && (
            <select
              className="select mono"
              value={matchingFolderCsv ? matchingFolderCsv.path : ""}
              onChange={(e) => {
                if (e.target.value) {
                  setSlotFiles((prev) => ({ ...prev, [key]: e.target.value }));
                  setError(null);
                }
              }}
            >
              <option value="">-- Select from folder CSVs --</option>
              {folderCsvs.map((f) => (
                <option key={f.path} value={f.path}>
                  {f.name} ({formatBytes(f.size_bytes)})
                </option>
              ))}
            </select>
          )}
          <input
            className="input mono"
            value={currentPath}
            onChange={(e) =>
              setSlotFiles((prev) => ({
                ...prev,
                [key]: e.target.value,
              }))
            }
            placeholder={`Path to ${slotName}.csv`}
          />
        </div>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => handleBrowseSlotFile(fsName, slotName)}
        >
          <FileSpreadsheet size={14} />
          Pick CSV
        </button>
      </div>
    );
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true">
      <div className="modal-card" style={{ maxWidth: 820 }}>
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <ShieldCheck size={18} color="#38bdf8" />
              Select Active File Set &amp; Working Folder
            </h2>
            <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
              No CSV files are read or scanned until you confirm your active file
              set, folder, and slot assignments.
            </div>
          </div>
          <div className="row-flex">
            <button
              type="button"
              className="btn btn-sm"
              onClick={onConfigReload}
              title="Reload config/file_sets.json"
            >
              <RefreshCw size={13} /> Reload Config
            </button>
            {canDismiss && (
              <button
                className="btn btn-sm"
                onClick={onClose}
                aria-label="Close"
              >
                <X size={14} />
              </button>
            )}
          </div>
        </div>

        {configError && (
          <div className="alert alert-err">
            Config load error: {configError}
          </div>
        )}
        {error && <div className="alert alert-err">{error}</div>}
        {infoMsg && <div className="alert alert-ok">{infoMsg}</div>}

        <div className="grid-2" style={{ marginBottom: 14 }}>
          <div>
            <label className="field-label">1. Working Folder</label>
            <div className="row-flex" style={{ flexWrap: "nowrap" }}>
              <input
                className="input mono"
                value={folderPath}
                onChange={(e) => setFolderPath(e.target.value)}
                placeholder="C:\data\my_csv_folder"
              />
              <button
                type="button"
                className="btn"
                onClick={handleBrowseFolder}
              >
                <FolderOpen size={15} />
                Browse
              </button>
            </div>
          </div>

          <div>
            <div
              className="row-flex"
              style={{ justifyContent: "space-between", marginBottom: 4 }}
            >
              <label className="field-label" style={{ marginBottom: 0 }}>
                2. Active File Set
              </label>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setCreatingFileSet((prev) => !prev);
                  setError(null);
                }}
              >
                <Plus size={12} />
                {creatingFileSet ? "Close Creator" : "New File Set"}
              </button>
            </div>
            <select
              className="select"
              value={activeSetName}
              onChange={(e) => setSelectedFileSet(e.target.value)}
            >
              {fileSetNames.length === 0 && (
                <option value="">-- No file sets loaded --</option>
              )}
              {fileSetNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            {activeSetSpec?.description && (
              <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                {activeSetSpec.description}
              </div>
            )}
          </div>
        </div>

        {/* Inline New File Set Creator */}
        {creatingFileSet && (
          <div
            className="report-card"
            style={{
              marginBottom: 16,
              borderColor: "rgba(56, 189, 248, 0.5)",
              background: "rgba(56, 189, 248, 0.06)",
            }}
          >
            <div
              className="row-flex"
              style={{ justifyContent: "space-between", marginBottom: 10 }}
            >
              <div style={{ fontWeight: 700, fontSize: 13 }}>
                Create New File Set in <code>config/file_sets.json</code>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={savingFs}
                onClick={handleCreateFileSet}
              >
                <Save size={13} />
                {savingFs ? "Saving..." : "Save File Set"}
              </button>
            </div>

            <div className="grid-2" style={{ marginBottom: 10 }}>
              <div>
                <label className="field-label">File Set Name</label>
                <input
                  className="input"
                  value={newFsName}
                  onChange={(e) => setNewFsName(e.target.value)}
                  placeholder="e.g. Static, CapacityRun, Daily"
                />
              </div>
              <div>
                <label className="field-label">Description (optional)</label>
                <input
                  className="input"
                  value={newFsDesc}
                  onChange={(e) => setNewFsDesc(e.target.value)}
                  placeholder="Short description of this file set"
                />
              </div>
            </div>

            {folderCsvs.length > 0 && (
              <div style={{ marginBottom: 10 }}>
                <div
                  className="row-flex"
                  style={{ justifyContent: "space-between", marginBottom: 6 }}
                >
                  <label className="field-label" style={{ marginBottom: 0 }}>
                    Pick CSVs from Working Folder as Slots ({checkedStems.length}{" "}
                    selected)
                  </label>
                  <div className="row-flex" style={{ gap: 6 }}>
                    <input
                      className="input"
                      style={{ width: 180, padding: "4px 8px", fontSize: 12 }}
                      value={csvFilter}
                      onChange={(e) => setCsvFilter(e.target.value)}
                      placeholder="Filter CSVs..."
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        setCheckedStems(filteredFolderCsvs.map((f) => f.stem))
                      }
                    >
                      Select Shown
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setCheckedStems([])}
                    >
                      Clear
                    </button>
                  </div>
                </div>
                <div
                  style={{
                    maxHeight: 170,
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
                  {filteredFolderCsvs.map((f) => {
                    const checked = checkedStems.includes(f.stem);
                    return (
                      <label
                        key={f.path}
                        className="chip"
                        style={{
                          cursor: "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                          border: checked
                            ? "1px solid var(--accent)"
                            : "1px solid transparent",
                          background: checked
                            ? "rgba(56, 189, 248, 0.16)"
                            : undefined,
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleCheckedStem(f.stem)}
                        />
                        {f.name}{" "}
                        <span className="muted">
                          ({formatBytes(f.size_bytes)})
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            <div>
              <label className="field-label">
                Additional Slot Names (optional, comma-separated)
              </label>
              <input
                className="input mono"
                value={manualSlots}
                onChange={(e) => setManualSlots(e.target.value)}
                placeholder="e.g. equipment_info, equipment_availability"
              />
            </div>
          </div>
        )}

        {!creatingFileSet && folderCsvs.length > 0 && (
          <div className="report-card" style={{ marginBottom: 14 }}>
            <div className="field-label">
              CSV Files in Selected Folder ({folderCsvs.length}) — reference only
            </div>
            <div
              className="chip-list"
              style={{ maxHeight: 120, overflowY: "auto" }}
            >
              {folderCsvs.map((f) => (
                <span key={f.path} className="chip" title={f.path}>
                  {f.name}{" "}
                  <span className="muted">({formatBytes(f.size_bytes)})</span>
                </span>
              ))}
            </div>
          </div>
        )}

        {activeSetSpec && (
          <div style={{ marginBottom: 16 }}>
            <label className="field-label">
              Slots in {activeSetName} (assign CSV files explicitly)
            </label>
            {Object.entries(activeSetSpec.slots).map(([slotName, slotSpec]) =>
              renderSlotRow(
                activeSetName,
                slotName,
                slotSpec.required_columns,
                false
              )
            )}
          </div>
        )}

        {otherSetNames.length > 0 && fileSetsConfig && (
          <div style={{ marginBottom: 16 }}>
            <label className="field-label">
              Additional File Sets (optional — for cross-set chained joins)
            </label>
            {otherSetNames.map((fsName) =>
              Object.entries(fileSetsConfig.file_sets[fsName].slots).map(
                ([slotName, slotSpec]) =>
                  renderSlotRow(
                    fsName,
                    slotName,
                    slotSpec.required_columns,
                    true
                  )
              )
            )}
          </div>
        )}

        <div className="row-flex" style={{ justifyContent: "flex-end" }}>
          {canDismiss && (
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleConfirm}
          >
            Confirm File Set &amp; Unlock Workspace
          </button>
        </div>
      </div>
    </div>
  );
};
