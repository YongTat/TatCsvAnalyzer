import React, { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Copy,
  FilePenLine,
  Plus,
  Save,
  Search,
  Trash2,
} from "lucide-react";
import {
  FolderCsvEntry,
  JoinEndpoint,
  JoinKeySpec,
  JoinRule,
  WorkspaceConfigPayload,
} from "../types";

interface RuleEditorProps {
  workspace: WorkspaceConfigPayload | null;
  folderCsvs: FolderCsvEntry[];
  onConfigReload: () => Promise<void>;
}

interface EndpointDraft {
  mode: "slot" | "from_output";
  file_set: string;
  slot: string;
  from_output: string;
  alias: string;
}

function toEndpointDraft(
  ep: JoinEndpoint,
  defaultFs: string
): EndpointDraft {
  const isFromOut = Boolean(ep.from_output && ep.from_output.trim().length > 0);
  return {
    mode: isFromOut ? "from_output" : "slot",
    file_set: ep.file_set ?? defaultFs,
    slot: ep.slot ?? "",
    from_output: ep.from_output ?? "",
    alias: ep.alias ?? "",
  };
}

function fromEndpointDraft(draft: EndpointDraft): JoinEndpoint {
  if (draft.mode === "from_output") {
    return {
      from_output: draft.from_output.trim(),
      alias: draft.alias.trim() || undefined,
    };
  }
  return {
    file_set: draft.file_set.trim(),
    slot: draft.slot.trim(),
    alias: draft.alias.trim() || undefined,
  };
}

export const RuleEditor: React.FC<RuleEditorProps> = ({
  workspace,
  folderCsvs,
  onConfigReload,
}) => {
  const rules = workspace?.join_rules ?? [];
  const fileSetNames = useMemo(
    () => (workspace ? Object.keys(workspace.file_sets.file_sets) : []),
    [workspace]
  );
  const defaultFs = fileSetNames[0] ?? "Primary";

  const [searchTerm, setSearchTerm] = useState("");
  const [originalName, setOriginalName] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [joinType, setJoinType] = useState("left");
  const [saveAs, setSaveAs] = useState("");
  const [left, setLeft] = useState<EndpointDraft>({
    mode: "slot",
    file_set: defaultFs,
    slot: "",
    from_output: "",
    alias: "t1",
  });
  const [right, setRight] = useState<EndpointDraft>({
    mode: "slot",
    file_set: defaultFs,
    slot: "",
    from_output: "",
    alias: "t2",
  });
  const [keys, setKeys] = useState<JoinKeySpec[]>([
    { left: "", right: "", trim: true, case_insensitive: false },
  ]);
  const [leftCols, setLeftCols] = useState("");
  const [rightCols, setRightCols] = useState("");
  const [checkMissing, setCheckMissing] = useState(true);
  const [flagUnmatched, setFlagUnmatched] = useState(true);
  const [flagDuplicates, setFlagDuplicates] = useState(true);
  const [sampleLimit, setSampleLimit] = useState(25);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const loadRuleIntoForm = (rule: JoinRule, asCopy = false) => {
    setOriginalName(asCopy ? null : rule.name);
    setName(asCopy ? `${rule.name}_copy` : rule.name);
    setDescription(rule.description ?? "");
    setJoinType(rule.join_type || "left");
    setSaveAs(asCopy ? "" : rule.save_as ?? "");
    setLeft(toEndpointDraft(rule.left, defaultFs));
    setRight(toEndpointDraft(rule.right, defaultFs));
    setKeys(
      rule.keys.length > 0
        ? rule.keys.map((k) => ({ ...k }))
        : [{ left: "", right: "", trim: true, case_insensitive: false }]
    );
    setLeftCols((rule.select_columns?.left ?? []).join(", "));
    setRightCols((rule.select_columns?.right ?? []).join(", "));
    setCheckMissing(rule.precheck?.check_missing_columns ?? true);
    setFlagUnmatched(rule.precheck?.flag_unmatched_left_keys ?? true);
    setFlagDuplicates(rule.precheck?.flag_duplicate_right_keys ?? true);
    setSampleLimit(rule.precheck?.sample_limit ?? 25);
    setError(null);
    setStatusMsg(asCopy ? `Duplicated '${rule.name}' as new draft.` : null);
  };

  const startNewRule = () => {
    setOriginalName(null);
    setName("");
    setDescription("");
    setJoinType("left");
    setSaveAs("");
    setLeft({
      mode: "slot",
      file_set: defaultFs,
      slot: "",
      from_output: "",
      alias: "t1",
    });
    setRight({
      mode: "slot",
      file_set: defaultFs,
      slot: "",
      from_output: "",
      alias: "t2",
    });
    setKeys([{ left: "", right: "", trim: true, case_insensitive: false }]);
    setLeftCols("");
    setRightCols("");
    setCheckMissing(true);
    setFlagUnmatched(true);
    setFlagDuplicates(true);
    setSampleLimit(25);
    setError(null);
    setStatusMsg("Creating a new join rule.");
  };

  // Auto-select the first rule on initial load if nothing is selected
  useEffect(() => {
    if (rules.length > 0 && !originalName && !name) {
      loadRuleIntoForm(rules[0]);
    }
  }, [rules]);

  const filteredRules = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return rules;
    return rules.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q) ||
        (r.save_as ?? "").toLowerCase().includes(q)
    );
  }, [rules, searchTerm]);

  const availableOutputs = useMemo(
    () =>
      rules
        .map((r) => r.save_as)
        .filter((s): s is string => Boolean(s && s.trim().length > 0)),
    [rules]
  );

  const slotsForFileSet = (fsName: string): string[] => {
    const spec = workspace?.file_sets.file_sets[fsName];
    const configured = spec ? Object.keys(spec.slots) : [];
    const stems = folderCsvs.map((c) => c.stem);
    return Array.from(new Set([...configured, ...stems]));
  };

  const parseCsvList = (raw: string): string[] =>
    raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

  const draftRule: JoinRule = useMemo(
    () => ({
      name: name.trim() || "unnamed_rule",
      description: description.trim(),
      left: fromEndpointDraft(left),
      right: fromEndpointDraft(right),
      keys,
      join_type: joinType,
      select_columns: {
        left: parseCsvList(leftCols),
        right: parseCsvList(rightCols),
      },
      precheck: {
        check_missing_columns: checkMissing,
        flag_unmatched_left_keys: flagUnmatched,
        flag_duplicate_right_keys: flagDuplicates,
        sample_limit: sampleLimit,
      },
      save_as: saveAs.trim() ? saveAs.trim() : null,
    }),
    [
      name,
      description,
      left,
      right,
      keys,
      joinType,
      leftCols,
      rightCols,
      checkMissing,
      flagUnmatched,
      flagDuplicates,
      sampleLimit,
      saveAs,
    ]
  );

  const handleSave = async (
    targetFile: "join_rules.json" | "local_overrides.json"
  ) => {
    if (!name.trim()) {
      setError("Rule Name is required.");
      return;
    }
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    try {
      await invoke("upsert_join_rule", {
        configDir: workspace?.config_dir ?? null,
        originalName,
        ruleJson: draftRule,
        targetFile,
      });
      await onConfigReload();
      setOriginalName(draftRule.name);
      setStatusMsg(
        `${originalName ? "Updated" : "Saved"} rule '${draftRule.name}' in ${targetFile}.`
      );
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (ruleName: string) => {
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    try {
      await invoke("delete_join_rule", {
        configDir: workspace?.config_dir ?? null,
        ruleName,
      });
      await onConfigReload();
      if (originalName === ruleName) {
        startNewRule();
      }
      setStatusMsg(`Deleted rule '${ruleName}'.`);
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const renderEndpointEditor = (
    label: string,
    ep: EndpointDraft,
    setEp: React.Dispatch<React.SetStateAction<EndpointDraft>>,
    listId: string
  ) => {
    const slotSuggestions = slotsForFileSet(ep.file_set);
    return (
      <div className="report-card" style={{ marginBottom: 10 }}>
        <div
          className="row-flex"
          style={{ justifyContent: "space-between", marginBottom: 8 }}
        >
          <span className="field-label" style={{ marginBottom: 0 }}>
            {label}
          </span>
          <select
            className="select"
            style={{ width: 190 }}
            value={ep.mode}
            onChange={(e) =>
              setEp((prev) => ({
                ...prev,
                mode: e.target.value as "slot" | "from_output",
              }))
            }
          >
            <option value="slot">File Set + Slot</option>
            <option value="from_output">Previous Output (from_output)</option>
          </select>
        </div>

        {ep.mode === "slot" ? (
          <div className="grid-3">
            <div>
              <label className="field-label">File Set</label>
              <input
                className="input"
                list="editor-file-sets"
                value={ep.file_set}
                onChange={(e) =>
                  setEp((prev) => ({ ...prev, file_set: e.target.value }))
                }
              />
            </div>
            <div>
              <label className="field-label">Slot</label>
              <input
                className="input mono"
                list={listId}
                value={ep.slot}
                onChange={(e) =>
                  setEp((prev) => ({ ...prev, slot: e.target.value }))
                }
                placeholder="e.g. equipment_info"
              />
              <datalist id={listId}>
                {slotSuggestions.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            </div>
            <div>
              <label className="field-label">Alias</label>
              <input
                className="input mono"
                value={ep.alias}
                onChange={(e) =>
                  setEp((prev) => ({ ...prev, alias: e.target.value }))
                }
              />
            </div>
          </div>
        ) : (
          <div className="grid-2">
            <div>
              <label className="field-label">From Output (save_as)</label>
              <input
                className="input mono"
                list="editor-outputs"
                value={ep.from_output}
                onChange={(e) =>
                  setEp((prev) => ({ ...prev, from_output: e.target.value }))
                }
                placeholder="e.g. orders_enriched"
              />
            </div>
            <div>
              <label className="field-label">Alias</label>
              <input
                className="input mono"
                value={ep.alias}
                onChange={(e) =>
                  setEp((prev) => ({ ...prev, alias: e.target.value }))
                }
              />
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "360px minmax(0, 1fr)",
        gap: 16,
        alignItems: "start",
      }}
    >
      {/* Left Pane: Existing Rules Browser */}
      <div className="card" style={{ marginBottom: 0 }}>
        <div className="card-header">
          <h2 className="card-title">
            <FilePenLine size={16} color="#38bdf8" />
            Existing Rules ({rules.length})
          </h2>
          <button className="btn btn-sm btn-primary" onClick={startNewRule}>
            <Plus size={13} /> New Rule
          </button>
        </div>

        <div
          className="row-flex"
          style={{ marginBottom: 12, flexWrap: "nowrap" }}
        >
          <Search size={14} className="muted" />
          <input
            className="input"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Filter rules by name or output..."
          />
        </div>

        {filteredRules.length === 0 ? (
          <div className="muted" style={{ fontSize: 13, padding: "12px 0" }}>
            No matching rules found. Click &quot;New Rule&quot; to create one.
          </div>
        ) : (
          filteredRules.map((rule, idx) => {
            const isSelected = originalName === rule.name;
            const leftLabel = rule.left.from_output
              ? `out:${rule.left.from_output}`
              : `${rule.left.file_set}.${rule.left.slot}`;
            const rightLabel = rule.right.from_output
              ? `out:${rule.right.from_output}`
              : `${rule.right.file_set}.${rule.right.slot}`;

            return (
              <div
                key={rule.name}
                className="report-card"
                onClick={() => loadRuleIntoForm(rule)}
                style={{
                  cursor: "pointer",
                  borderColor: isSelected
                    ? "var(--accent)"
                    : "var(--border-subtle)",
                  background: isSelected
                    ? "rgba(56, 189, 248, 0.1)"
                    : "var(--surface-alt)",
                }}
              >
                <div
                  className="row-flex"
                  style={{ justifyContent: "space-between", marginBottom: 4 }}
                >
                  <span className="mono" style={{ fontWeight: 700 }}>
                    {idx + 1}. {rule.name}
                  </span>
                  <span className="badge badge-ok">
                    {rule.join_type.toUpperCase()}
                  </span>
                </div>
                {rule.description && (
                  <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>
                    {rule.description}
                  </div>
                )}
                <div className="mono muted" style={{ fontSize: 11 }}>
                  {leftLabel} ⋈ {rightLabel}
                </div>
                <div
                  className="row-flex"
                  style={{
                    justifyContent: "space-between",
                    marginTop: 8,
                  }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div>
                    {rule.save_as && (
                      <span className="chip">save_as: {rule.save_as}</span>
                    )}
                  </div>
                  <div className="row-flex" style={{ gap: 6 }}>
                    <button
                      className="btn btn-sm"
                      title="Duplicate rule"
                      onClick={() => loadRuleIntoForm(rule, true)}
                    >
                      <Copy size={12} />
                    </button>
                    <button
                      className="btn btn-sm"
                      title="Delete rule"
                      disabled={saving}
                      onClick={() => handleDelete(rule.name)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Right Pane: Rule Editor Form + Live JSON */}
      <div>
        {error && <div className="alert alert-err">{error}</div>}
        {statusMsg && <div className="alert alert-ok">{statusMsg}</div>}

        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">
                {originalName
                  ? `Editing Rule: ${originalName}`
                  : "New Join Rule"}
              </h2>
              <div className="muted" style={{ fontSize: 12 }}>
                Missing slots are automatically registered in{" "}
                <code>config/file_sets.json</code> when saving.
              </div>
            </div>
            <div className="row-flex">
              {originalName && (
                <button
                  className="btn btn-sm"
                  disabled={saving}
                  onClick={() => handleDelete(originalName)}
                >
                  <Trash2 size={14} /> Delete
                </button>
              )}
              <button
                className="btn btn-sm"
                disabled={saving}
                onClick={() => handleSave("local_overrides.json")}
              >
                <Save size={14} /> Save to local_overrides.json
              </button>
              <button
                className="btn btn-sm btn-primary"
                disabled={saving}
                onClick={() => handleSave("join_rules.json")}
              >
                <Save size={14} /> Save to join_rules.json
              </button>
            </div>
          </div>

          <datalist id="editor-file-sets">
            {fileSetNames.map((n) => (
              <option key={n} value={n} />
            ))}
          </datalist>
          <datalist id="editor-outputs">
            {availableOutputs.map((o) => (
              <option key={o} value={o} />
            ))}
          </datalist>

          <div className="grid-2" style={{ marginBottom: 10 }}>
            <div>
              <label className="field-label">Rule Name</label>
              <input
                className="input mono"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. check_equipment_availability"
              />
            </div>
            <div>
              <label className="field-label">Join Type</label>
              <select
                className="select"
                value={joinType}
                onChange={(e) => setJoinType(e.target.value)}
              >
                <option value="left">left (keep all left rows)</option>
                <option value="inner">inner (matched rows only)</option>
                <option value="anti">anti (unmatched left rows only)</option>
                <option value="semi">semi (matched left rows only)</option>
                <option value="right">right</option>
                <option value="full">full (outer)</option>
              </select>
            </div>
          </div>

          <div className="grid-2" style={{ marginBottom: 12 }}>
            <div>
              <label className="field-label">Description</label>
              <input
                className="input"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="What does this join check or produce?"
              />
            </div>
            <div>
              <label className="field-label">Save Output As (for chaining)</label>
              <input
                className="input mono"
                value={saveAs}
                onChange={(e) => setSaveAs(e.target.value)}
                placeholder="optional, e.g. step1_out"
              />
            </div>
          </div>

          {renderEndpointEditor("Left Input", left, setLeft, "editor-left-slots")}
          {renderEndpointEditor("Right Input", right, setRight, "editor-right-slots")}

          <div style={{ marginBottom: 12 }}>
            <div
              className="row-flex"
              style={{ justifyContent: "space-between", marginBottom: 6 }}
            >
              <label className="field-label" style={{ marginBottom: 0 }}>
                Join Keys
              </label>
              <button
                className="btn btn-sm"
                onClick={() =>
                  setKeys((prev) => [
                    ...prev,
                    { left: "", right: "", trim: true, case_insensitive: false },
                  ])
                }
              >
                <Plus size={13} /> Add Key
              </button>
            </div>
            {keys.map((k, idx) => (
              <div
                key={idx}
                className="row-flex"
                style={{ marginBottom: 6, flexWrap: "nowrap" }}
              >
                <input
                  className="input mono"
                  value={k.left}
                  placeholder="left_col"
                  onChange={(e) =>
                    setKeys((prev) =>
                      prev.map((item, i) =>
                        i === idx ? { ...item, left: e.target.value } : item
                      )
                    )
                  }
                />
                <span>=</span>
                <input
                  className="input mono"
                  value={k.right}
                  placeholder="right_col"
                  onChange={(e) =>
                    setKeys((prev) =>
                      prev.map((item, i) =>
                        i === idx ? { ...item, right: e.target.value } : item
                      )
                    )
                  }
                />
                <label className="row-flex" style={{ fontSize: 11, gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={k.trim}
                    onChange={(e) =>
                      setKeys((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, trim: e.target.checked } : item
                        )
                      )
                    }
                  />
                  trim
                </label>
                <label className="row-flex" style={{ fontSize: 11, gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={k.case_insensitive}
                    onChange={(e) =>
                      setKeys((prev) =>
                        prev.map((item, i) =>
                          i === idx
                            ? { ...item, case_insensitive: e.target.checked }
                            : item
                        )
                      )
                    }
                  />
                  ci
                </label>
                <button
                  className="btn btn-sm"
                  disabled={keys.length <= 1}
                  onClick={() =>
                    setKeys((prev) => prev.filter((_, i) => i !== idx))
                  }
                  aria-label="Remove key"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>

          <div className="grid-2" style={{ marginBottom: 12 }}>
            <div>
              <label className="field-label">
                Select Left Columns (blank = all columns)
              </label>
              <input
                className="input mono"
                value={leftCols}
                onChange={(e) => setLeftCols(e.target.value)}
                placeholder="col1, col2"
              />
            </div>
            <div>
              <label className="field-label">
                Select Right Columns (blank = all columns)
              </label>
              <input
                className="input mono"
                value={rightCols}
                onChange={(e) => setRightCols(e.target.value)}
                placeholder="col3, col4"
              />
            </div>
          </div>

          <div className="report-card" style={{ marginBottom: 12 }}>
            <div className="field-label">Pre-Analysis Checks</div>
            <div className="row-flex" style={{ fontSize: 12, gap: 16 }}>
              <label className="row-flex" style={{ gap: 6 }}>
                <input
                  type="checkbox"
                  checked={checkMissing}
                  onChange={(e) => setCheckMissing(e.target.checked)}
                />
                Check missing columns
              </label>
              <label className="row-flex" style={{ gap: 6 }}>
                <input
                  type="checkbox"
                  checked={flagUnmatched}
                  onChange={(e) => setFlagUnmatched(e.target.checked)}
                />
                Flag unmatched left keys
              </label>
              <label className="row-flex" style={{ gap: 6 }}>
                <input
                  type="checkbox"
                  checked={flagDuplicates}
                  onChange={(e) => setFlagDuplicates(e.target.checked)}
                />
                Flag duplicate right keys
              </label>
              <label className="row-flex" style={{ gap: 6 }}>
                Sample limit:
                <input
                  type="number"
                  className="input mono"
                  style={{ width: 70 }}
                  min={1}
                  max={500}
                  value={sampleLimit}
                  onChange={(e) =>
                    setSampleLimit(Math.max(1, Number(e.target.value) || 25))
                  }
                />
              </label>
            </div>
          </div>

          <div>
            <div className="field-label">Live JSON Preview</div>
            <div className="code-block" style={{ maxHeight: 220 }}>
              {JSON.stringify(draftRule, null, 2)}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
