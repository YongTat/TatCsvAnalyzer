import React, { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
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
import { SearchableSelect } from "./SearchableSelect";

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
  onSkipToExplorer?: () => void;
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
  onSkipToExplorer,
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
  const [selectedAdditionalSets, setSelectedAdditionalSets] = useState<
    string[]
  >([]);
  const [showUnmatchedSlots, setShowUnmatchedSlots] = useState<boolean>(true);
  const [showMatchedSlots, setShowMatchedSlots] = useState<boolean>(false);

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
        if (cancelled) return;
        setFolderCsvs(list);

        // Auto-select name-matched CSVs (case-insensitive stem match) for any unassigned slots
        // or slots that belonged to a previous folder
        if (fileSetsConfig && list.length > 0) {
          const byStem = new Map<string, FolderCsvEntry>();
          for (const entry of list) {
            byStem.set(entry.stem.toLowerCase(), entry);
          }

          setSlotFiles((prev) => {
            const next = { ...prev };
            let matchedCount = 0;
            for (const [fsName, fsSpec] of Object.entries(
              fileSetsConfig.file_sets
            )) {
              for (const slotName of Object.keys(fsSpec.slots)) {
                const key = `${fsName}.${slotName}`;
                const existing = (next[key] ?? "").trim();
                const inCurrentFolder = list.some(
                  (f) => f.path.toLowerCase() === existing.toLowerCase()
                );
                if (!existing || !inCurrentFolder) {
                  const match = byStem.get(slotName.toLowerCase());
                  if (match) {
                    next[key] = match.path;
                    matchedCount++;
                  }
                }
              }
            }
            if (matchedCount > 0) {
              setInfoMsg(
                `Auto-matched ${matchedCount} slot(s) to CSV files in the selected folder.`
              );
            }
            return next;
          });
        }
      })
      .catch(() => {
        if (!cancelled) setFolderCsvs([]);
      });
    return () => {
      cancelled = true;
    };
  }, [folderPath, isOpen, fileSetsConfig]);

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
            <SearchableSelect
              options={folderCsvs.map((f) => ({
                value: f.path,
                label: f.name,
                meta: formatBytes(f.size_bytes),
              }))}
              value={matchingFolderCsv ? matchingFolderCsv.path : ""}
              onChange={(val) => {
                if (val) {
                  setSlotFiles((prev) => ({ ...prev, [key]: val }));
                  setError(null);
                }
              }}
              placeholder="-- Select or search folder CSVs --"
              searchPlaceholder="Search CSV file name..."
            />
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

        {fileSetNames.length === 0 && !creatingFileSet && !configError && (
          <div
            className="report-card"
            style={{
              marginBottom: 14,
              borderColor: "rgba(56, 189, 248, 0.45)",
              background: "rgba(56, 189, 248, 0.08)",
            }}
          >
            <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 4 }}>
              Welcome to TatCsvAnalyser!
            </div>
            <div className="muted" style={{ fontSize: 12, lineHeight: 1.5 }}>
              No File Sets are configured yet (an empty <code>config/</code>{" "}
              folder was automatically initialized for you). Select a{" "}
              <strong>Working Folder</strong> below and click{" "}
              <strong>+ New File Set</strong> to get started, or click{" "}
              <strong>Skip to CSV Explorer</strong> to inspect and query CSV
              files right away — you can also import a shared JSON bundle later
              from the <strong>Rule Editor</strong>.
            </div>
          </div>
        )}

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

        {activeSetSpec &&
          (() => {
            const hasFolder = folderPath.trim().length > 0;
            const allActiveSlots = Object.entries(activeSetSpec.slots);
            const matchedSlots = allActiveSlots.filter(([slotName]) => {
              const p = (slotFiles[`${activeSetName}.${slotName}`] ?? "").trim();
              return p.length > 0;
            });

            if (!hasFolder && matchedSlots.length === 0) {
              return (
                <div
                  className="muted"
                  style={{
                    fontSize: 12,
                    marginBottom: 16,
                    padding: "10px 12px",
                    borderRadius: 8,
                    background: "var(--surface-alt)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  Select a <strong>Working Folder</strong> above to auto-match
                  the {allActiveSlots.length} slot(s) in{" "}
                  <strong>{activeSetName}</strong>, or click{" "}
                  <strong>Skip to CSV Explorer</strong> below.
                </div>
              );
            }

            const unmatchedSlots = allActiveSlots.filter(([slotName]) => {
              const p = (slotFiles[`${activeSetName}.${slotName}`] ?? "").trim();
              return p.length === 0;
            });

            return (
              <div style={{ marginBottom: 16 }}>
                {/* 1. Needs Manual Selection (Not Found) */}
                {unmatchedSlots.length > 0 ? (
                  <div
                    className="report-card"
                    style={{
                      marginBottom: 10,
                      borderColor: "rgba(245, 158, 11, 0.45)",
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setShowUnmatchedSlots((prev) => !prev)}
                      style={{
                        width: "100%",
                        background: "transparent",
                        border: "none",
                        color: "var(--text)",
                        padding: 0,
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                      }}
                    >
                      <span className="row-flex" style={{ gap: 8 }}>
                        <span className="badge badge-warn">
                          Needs Manual Selection ({unmatchedSlots.length})
                        </span>
                        <span className="muted" style={{ fontSize: 12 }}>
                          CSVs not auto-matched in folder
                        </span>
                      </span>
                      {showUnmatchedSlots ? (
                        <ChevronUp size={15} />
                      ) : (
                        <ChevronDown size={15} />
                      )}
                    </button>

                    {showUnmatchedSlots && (
                      <div
                        style={{
                          marginTop: 10,
                          maxHeight: 280,
                          overflowY: "auto",
                        }}
                      >
                        {unmatchedSlots.map(([slotName, slotSpec]) =>
                          renderSlotRow(
                            activeSetName,
                            slotName,
                            slotSpec.required_columns,
                            false
                          )
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  allActiveSlots.length > 0 && (
                    <div
                      className="alert alert-ok"
                      style={{
                        marginBottom: 10,
                        padding: "8px 12px",
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                      }}
                    >
                      <CheckCircle2 size={15} />
                      All {matchedSlots.length} slots in{" "}
                      <strong>{activeSetName}</strong> are matched!
                    </div>
                  )
                )}

                {/* 2. Matched / Assigned CSVs (collapsed by default so user can expand to verify paths) */}
                {matchedSlots.length > 0 && (
                  <div
                    className="report-card"
                    style={{
                      marginBottom: 0,
                      borderColor: "rgba(34, 197, 94, 0.35)",
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setShowMatchedSlots((prev) => !prev)}
                      style={{
                        width: "100%",
                        background: "transparent",
                        border: "none",
                        color: "var(--text)",
                        padding: 0,
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                      }}
                    >
                      <span className="row-flex" style={{ gap: 8 }}>
                        <span className="badge badge-ok">
                          Matched / Assigned CSVs ({matchedSlots.length})
                        </span>
                        <span className="muted" style={{ fontSize: 12 }}>
                          Click to verify or change file paths
                        </span>
                      </span>
                      {showMatchedSlots ? (
                        <ChevronUp size={15} />
                      ) : (
                        <ChevronDown size={15} />
                      )}
                    </button>

                    {showMatchedSlots && (
                      <div
                        style={{
                          marginTop: 10,
                          maxHeight: 280,
                          overflowY: "auto",
                        }}
                      >
                        {matchedSlots.map(([slotName, slotSpec]) =>
                          renderSlotRow(
                            activeSetName,
                            slotName,
                            slotSpec.required_columns,
                            false
                          )
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })()}

        {otherSetNames.length > 0 &&
          fileSetsConfig &&
          folderPath.trim().length > 0 && (
            <div style={{ marginBottom: 16 }}>
              <div
                className="row-flex"
                style={{
                  justifyContent: "space-between",
                  marginBottom: selectedAdditionalSets.length > 0 ? 8 : 0,
                }}
              >
                <label className="field-label" style={{ marginBottom: 0 }}>
                  Additional File Sets (optional — select to include)
                </label>
                <div className="row-flex" style={{ gap: 6 }}>
                  {otherSetNames.map((fsName) => {
                    const isIncluded = selectedAdditionalSets.includes(fsName);
                    return (
                      <label
                        key={fsName}
                        className="chip"
                        style={{
                          cursor: "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                          border: isIncluded
                            ? "1px solid var(--accent)"
                            : "1px solid var(--border)",
                          background: isIncluded
                            ? "rgba(56, 189, 248, 0.16)"
                            : undefined,
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={isIncluded}
                          onChange={() =>
                            setSelectedAdditionalSets((prev) =>
                              prev.includes(fsName)
                                ? prev.filter((n) => n !== fsName)
                                : [...prev, fsName]
                            )
                          }
                        />
                        {fsName}
                      </label>
                    );
                  })}
                </div>
              </div>

              {selectedAdditionalSets
                .filter((fsName) => otherSetNames.includes(fsName))
                .map((fsName) =>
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

        <div
          className="row-flex"
          style={{
            justifyContent: "space-between",
            alignItems: "center",
            position: "sticky",
            bottom: -22,
            background: "var(--surface)",
            paddingTop: 12,
            paddingBottom: 4,
            marginTop: 4,
            borderTop: "1px solid var(--border-subtle)",
          }}
        >
          <div>
            {onSkipToExplorer && (
              <button
                type="button"
                className="btn"
                onClick={onSkipToExplorer}
                title="Open CSV Explorer immediately without configuring a File Set"
              >
                Skip to CSV Explorer
              </button>
            )}
          </div>
          <div className="row-flex">
            {canDismiss && (
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleConfirm}
              disabled={fileSetNames.length === 0}
            >
              Confirm File Set &amp; Unlock Workspace
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
