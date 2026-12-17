import React, { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Database,
  Plus,
  Save,
  Search,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import {
  FolderCsvEntry,
  SlotSpec,
  WorkspaceConfigPayload,
} from "../types";
import { SearchableSelect } from "./SearchableSelect";

interface FileSetEditorModalProps {
  isOpen: boolean;
  workspace: WorkspaceConfigPayload | null;
  activeFileSet: string | null;
  folderCsvs: FolderCsvEntry[];
  onConfigReload: () => Promise<void>;
  onClose: () => void;
}

interface EditableSlotRow {
  name: string;
  requiredCols: string;
}

function parseCsvList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export const FileSetEditorModal: React.FC<FileSetEditorModalProps> = ({
  isOpen,
  workspace,
  activeFileSet,
  folderCsvs,
  onConfigReload,
  onClose,
}) => {
  const fileSetsMap = workspace?.file_sets.file_sets ?? {};
  const fileSetNames = useMemo(() => Object.keys(fileSetsMap), [fileSetsMap]);

  const [selectedExisting, setSelectedExisting] = useState<string | null>(null);
  const [fsName, setFsName] = useState<string>("");
  const [description, setDescription] = useState<string>("");
  const [slots, setSlots] = useState<EditableSlotRow[]>([]);
  const [slotSearch, setSlotSearch] = useState<string>("");
  const [newSlotName, setNewSlotName] = useState<string>("");
  const [newSlotCols, setNewSlotCols] = useState<string>("");
  const [saving, setSaving] = useState<boolean>(false);
  const [confirmDelete, setConfirmDelete] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const loadFileSetIntoEditor = (name: string) => {
    const spec = fileSetsMap[name];
    if (!spec) return;
    setSelectedExisting(name);
    setFsName(name);
    setDescription(spec.description ?? "");
    setSlots(
      Object.entries(spec.slots).map(([slotName, slotSpec]) => ({
        name: slotName,
        requiredCols: (slotSpec.required_columns ?? []).join(", "),
      }))
    );
    setSlotSearch("");
    setConfirmDelete(false);
    setError(null);
    setStatusMsg(null);
  };

  const startNewFileSet = () => {
    setSelectedExisting(null);
    setFsName("");
    setDescription("");
    setSlots([]);
    setSlotSearch("");
    setConfirmDelete(false);
    setError(null);
    setStatusMsg("Creating a new File Set.");
  };

  useEffect(() => {
    if (!isOpen) return;
    const initial =
      (activeFileSet && fileSetsMap[activeFileSet] ? activeFileSet : null) ??
      fileSetNames[0] ??
      null;
    if (initial) {
      loadFileSetIntoEditor(initial);
    } else {
      startNewFileSet();
    }
  }, [isOpen]);

  const csvByStemLower = useMemo(() => {
    const m = new Map<string, FolderCsvEntry>();
    for (const f of folderCsvs) {
      m.set(f.stem.toLowerCase(), f);
    }
    return m;
  }, [folderCsvs]);

  const availableFolderCsvOptions = useMemo(() => {
    const existingLower = new Set(slots.map((s) => s.name.toLowerCase()));
    return folderCsvs
      .filter((f) => !existingLower.has(f.stem.toLowerCase()))
      .map((f) => ({
        value: f.stem,
        label: f.stem,
        meta: f.name,
      }));
  }, [folderCsvs, slots]);

  const filteredSlots = useMemo(() => {
    const q = slotSearch.trim().toLowerCase();
    if (!q) return slots;
    return slots.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.requiredCols.toLowerCase().includes(q)
    );
  }, [slots, slotSearch]);

  if (!isOpen) return null;

  const handleAddSlot = (slotNameRaw: string, colsRaw = "") => {
    const cleaned = slotNameRaw.trim().replace(/\.csv$/i, "");
    if (!cleaned) return;
    if (slots.some((s) => s.name.toLowerCase() === cleaned.toLowerCase())) {
      setError(`Slot '${cleaned}' is already in this File Set.`);
      return;
    }
    setSlots((prev) => [...prev, { name: cleaned, requiredCols: colsRaw }]);
    setNewSlotName("");
    setNewSlotCols("");
    setError(null);
  };

  const handleUpdateSlotCols = (slotName: string, nextCols: string) => {
    setSlots((prev) =>
      prev.map((s) =>
        s.name === slotName ? { ...s, requiredCols: nextCols } : s
      )
    );
  };

  const handleRemoveSlot = (slotName: string) => {
    setSlots((prev) => prev.filter((s) => s.name !== slotName));
  };

  const handleAutoFillHeaders = async (slotName: string) => {
    const match = csvByStemLower.get(slotName.toLowerCase());
    if (!match) return;
    try {
      const headers = await invoke<string[]>("get_csv_headers", {
        filePath: match.path,
      });
      handleUpdateSlotCols(slotName, headers.join(", "));
      setStatusMsg(
        `Loaded ${headers.length} header column(s) from ${match.name}.`
      );
    } catch (err) {
      setError(`Failed reading headers from ${match.name}: ${String(err)}`);
    }
  };

  const handleSave = async () => {
    const trimmedName = fsName.trim();
    if (!trimmedName) {
      setError("File Set name cannot be empty.");
      return;
    }
    if (slots.length === 0) {
      setError("Add at least one CSV slot before saving.");
      return;
    }

    const slotRecord: Record<string, SlotSpec> = {};
    for (const s of slots) {
      const sName = s.name.trim();
      if (!sName) continue;
      slotRecord[sName] = {
        required_columns: parseCsvList(s.requiredCols),
      };
    }

    setSaving(true);
    setError(null);
    setStatusMsg(null);
    try {
      // If renamed an existing file set, remove old key first
      if (selectedExisting && selectedExisting !== trimmedName) {
        await invoke<boolean>("delete_file_set", {
          configDir: workspace?.config_dir ?? null,
          fileSetName: selectedExisting,
        });
      }
      await invoke("upsert_file_set", {
        configDir: workspace?.config_dir ?? null,
        fileSetName: trimmedName,
        description: description.trim(),
        slots: slotRecord,
      });
      await onConfigReload();
      setSelectedExisting(trimmedName);
      setStatusMsg(
        `Saved File Set '${trimmedName}' (${Object.keys(slotRecord).length} slots) to file_sets.json.`
      );
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedExisting) return;
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    try {
      await invoke<boolean>("delete_file_set", {
        configDir: workspace?.config_dir ?? null,
        fileSetName: selectedExisting,
      });
      await onConfigReload();
      const remaining = fileSetNames.filter((n) => n !== selectedExisting);
      if (remaining.length > 0) {
        loadFileSetIntoEditor(remaining[0]);
      } else {
        startNewFileSet();
      }
      setStatusMsg(`Deleted File Set '${selectedExisting}'.`);
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
      setConfirmDelete(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-panel"
        style={{ maxWidth: 960, width: "94vw", maxHeight: "88vh", display: "flex", flexDirection: "column" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="row-flex"
          style={{ justifyContent: "space-between", marginBottom: 12 }}
        >
          <div>
            <h2 className="card-title row-flex">
              <Database size={17} color="#38bdf8" />
              File Set Editor
            </h2>
            <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
              Create, edit, or delete File Sets and manage their CSV slots and
              required columns in <code className="mono">config/file_sets.json</code>.
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={onClose}
            aria-label="Close"
          >
            <X size={14} />
          </button>
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "220px 1fr",
            gap: 14,
            minHeight: 0,
            flex: 1,
            overflow: "hidden",
          }}
        >
          {/* Left sidebar: list of file sets */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 8,
              borderRight: "1px solid var(--border-subtle)",
              paddingRight: 12,
              overflowY: "auto",
            }}
          >
            <button
              type="button"
              className="btn btn-sm btn-primary"
              style={{ width: "100%", justifyContent: "center" }}
              onClick={startNewFileSet}
            >
              <Plus size={13} />
              New File Set
            </button>

            {fileSetNames.map((name) => {
              const spec = fileSetsMap[name];
              const slotCount = Object.keys(spec?.slots ?? {}).length;
              const isSelected = selectedExisting === name;
              return (
                <button
                  key={name}
                  type="button"
                  onClick={() => loadFileSetIntoEditor(name)}
                  style={{
                    width: "100%",
                    textAlign: "left",
                    padding: "8px 10px",
                    borderRadius: 8,
                    border: `1px solid ${isSelected ? "var(--accent)" : "var(--border-subtle)"}`,
                    background: isSelected
                      ? "rgba(56, 189, 248, 0.12)"
                      : "var(--surface-alt)",
                    color: "var(--text)",
                    cursor: "pointer",
                  }}
                >
                  <div
                    className="row-flex"
                    style={{ justifyContent: "space-between", gap: 6 }}
                  >
                    <span className="mono" style={{ fontWeight: 700, fontSize: 12 }}>
                      {name}
                    </span>
                    <span className="chip" style={{ fontSize: 10 }}>
                      {slotCount}
                    </span>
                  </div>
                  {spec?.description && (
                    <div
                      className="muted"
                      style={{
                        fontSize: 11,
                        marginTop: 3,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {spec.description}
                    </div>
                  )}
                </button>
              );
            })}
          </div>

          {/* Right pane: selected file set editor */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 10,
              overflowY: "auto",
              paddingRight: 4,
            }}
          >
            <div className="grid-2">
              <div>
                <label className="field-label">File Set Name</label>
                <input
                  className="input mono"
                  value={fsName}
                  onChange={(e) => setFsName(e.target.value)}
                  placeholder="e.g. Static"
                />
              </div>
              <div>
                <label className="field-label">Description (optional)</label>
                <input
                  className="input"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Short description of this file set"
                />
              </div>
            </div>

            {/* Add Slot Controls */}
            <div
              style={{
                padding: 10,
                borderRadius: 8,
                background: "rgba(15, 23, 42, 0.45)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <div className="field-label" style={{ marginBottom: 6 }}>
                Add CSV Slot
              </div>
              <div
                className="row-flex"
                style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}
              >
                {availableFolderCsvOptions.length > 0 && (
                  <div style={{ flex: 1, minWidth: 210 }}>
                    <SearchableSelect
                      options={availableFolderCsvOptions}
                      value=""
                      onChange={(stem) => handleAddSlot(stem)}
                      placeholder="+ Pick CSV from Working Folder…"
                      searchPlaceholder="Search folder CSV..."
                    />
                  </div>
                )}
                <input
                  className="input mono"
                  style={{ width: 170 }}
                  value={newSlotName}
                  onChange={(e) => setNewSlotName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleAddSlot(newSlotName, newSlotCols);
                  }}
                  placeholder="Custom slot name"
                />
                <input
                  className="input mono"
                  style={{ flex: 1, minWidth: 160 }}
                  value={newSlotCols}
                  onChange={(e) => setNewSlotCols(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleAddSlot(newSlotName, newSlotCols);
                  }}
                  placeholder="Required cols (optional, comma-sep)"
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!newSlotName.trim()}
                  onClick={() => handleAddSlot(newSlotName, newSlotCols)}
                >
                  <Plus size={13} /> Add
                </button>
              </div>
            </div>

            {/* Slots List */}
            <div>
              <div
                className="row-flex"
                style={{ justifyContent: "space-between", marginBottom: 6 }}
              >
                <span className="field-label" style={{ marginBottom: 0 }}>
                  Configured Slots ({filteredSlots.length} / {slots.length})
                </span>
                {slots.length > 5 && (
                  <div
                    className="row-flex"
                    style={{
                      gap: 5,
                      padding: "2px 8px",
                      borderRadius: 6,
                      border: "1px solid var(--border)",
                      background: "var(--bg)",
                    }}
                  >
                    <Search size={12} color="#94a3b8" />
                    <input
                      type="text"
                      value={slotSearch}
                      onChange={(e) => setSlotSearch(e.target.value)}
                      placeholder="Filter slots..."
                      style={{
                        background: "transparent",
                        border: "none",
                        outline: "none",
                        color: "var(--text)",
                        fontSize: 12,
                        width: 150,
                        fontFamily: "var(--font-mono)",
                      }}
                    />
                  </div>
                )}
              </div>

              {slots.length === 0 ? (
                <div className="muted" style={{ fontSize: 12, padding: "10px 0" }}>
                  No slots yet. Pick a CSV from your Working Folder or add a
                  custom slot name above.
                </div>
              ) : (
                <div
                  style={{
                    maxHeight: 280,
                    overflowY: "auto",
                    border: "1px solid var(--border-subtle)",
                    borderRadius: 8,
                    background: "var(--bg)",
                  }}
                >
                  {filteredSlots.map((slot) => {
                    const hasFolderCsv = csvByStemLower.has(
                      slot.name.toLowerCase()
                    );
                    return (
                      <div
                        key={slot.name}
                        className="row-flex"
                        style={{
                          gap: 8,
                          padding: "7px 10px",
                          borderBottom: "1px solid rgba(51, 65, 85, 0.35)",
                          flexWrap: "nowrap",
                        }}
                      >
                        <span
                          className="mono"
                          style={{
                            width: 185,
                            flexShrink: 0,
                            fontSize: 12,
                            fontWeight: 600,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                          title={slot.name}
                        >
                          {slot.name}
                        </span>
                        <input
                          className="input mono"
                          style={{ flex: 1, fontSize: 12, padding: "4px 8px" }}
                          value={slot.requiredCols}
                          onChange={(e) =>
                            handleUpdateSlotCols(slot.name, e.target.value)
                          }
                          placeholder="Required columns (blank = any)"
                        />
                        {hasFolderCsv && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ padding: "4px 7px", flexShrink: 0 }}
                            onClick={() => handleAutoFillHeaders(slot.name)}
                            title="Read header row from matching CSV in Working Folder"
                          >
                            <Wand2 size={12} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ padding: "4px 7px", flexShrink: 0 }}
                          onClick={() => handleRemoveSlot(slot.name)}
                          title={`Remove slot '${slot.name}'`}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {error && <div className="alert alert-err">{error}</div>}
            {statusMsg && <div className="alert alert-ok">{statusMsg}</div>}

            <div
              className="row-flex"
              style={{
                justifyContent: "space-between",
                marginTop: "auto",
                paddingTop: 8,
                borderTop: "1px solid var(--border-subtle)",
              }}
            >
              <div>
                {selectedExisting &&
                  (!confirmDelete ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={saving}
                      onClick={() => setConfirmDelete(true)}
                      style={{ color: "#f87171" }}
                    >
                      <Trash2 size={13} /> Delete File Set
                    </button>
                  ) : (
                    <div className="row-flex" style={{ gap: 6 }}>
                      <span style={{ fontSize: 12, color: "#f87171" }}>
                        Delete &apos;{selectedExisting}&apos;?
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{
                          background: "#dc2626",
                          color: "#fff",
                          borderColor: "#dc2626",
                        }}
                        disabled={saving}
                        onClick={handleDelete}
                      >
                        Confirm Delete
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setConfirmDelete(false)}
                      >
                        Cancel
                      </button>
                    </div>
                  ))}
              </div>

              <div className="row-flex" style={{ gap: 8 }}>
                <button type="button" className="btn" onClick={onClose}>
                  Close
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={saving || !fsName.trim() || slots.length === 0}
                  onClick={handleSave}
                >
                  <Save size={14} />
                  {saving ? "Saving…" : "Save File Set"}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
