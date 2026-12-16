import React, { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderOpen, FileSpreadsheet, ShieldCheck, X } from "lucide-react";
import { FileSetsConfig, FolderCsvEntry, SessionContext } from "../types";

interface FileSetPromptModalProps {
  isOpen: boolean;
  canDismiss: boolean;
  fileSetsConfig: FileSetsConfig | null;
  initialSession: SessionContext;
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
  fileSetsConfig,
  initialSession,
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

  if (!isOpen) return null;

  const activeSetName = selectedFileSet || fileSetNames[0] || "";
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

  const handleConfirm = () => {
    if (!activeSetName) {
      setError("Please select an active File Set before proceeding.");
      return;
    }
    if (!folderPath.trim()) {
      setError("Please select or enter a working folder path.");
      return;
    }
    const assignedCount = Object.values(slotFiles).filter(
      (v) => v && v.trim().length > 0
    ).length;
    if (assignedCount === 0) {
      setError("Assign at least one CSV file to a slot before reading files.");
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
      <div className="modal-card">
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
          {canDismiss && (
            <button className="btn btn-sm" onClick={onClose} aria-label="Close">
              <X size={14} />
            </button>
          )}
        </div>

        {error && <div className="alert alert-err">{error}</div>}

        {fileSetNames.length === 0 && (
          <div className="alert alert-warn">
            No file sets are defined yet in <code>config/file_sets.json</code>.
            Add at least one file set and slot definition to{" "}
            <code>config/file_sets.json</code>, then reload the config.
          </div>
        )}

        <div className="grid-2" style={{ marginBottom: 14 }}>
          <div>
            <label className="field-label">Active File Set</label>
            <select
              className="select"
              value={activeSetName}
              onChange={(e) => setSelectedFileSet(e.target.value)}
            >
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

          <div>
            <label className="field-label">Working Folder</label>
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
        </div>

        {folderCsvs.length > 0 && (
          <div className="report-card" style={{ marginBottom: 14 }}>
            <div className="field-label">
              CSV Files in Selected Folder ({folderCsvs.length}) — reference only
            </div>
            <div className="chip-list">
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
