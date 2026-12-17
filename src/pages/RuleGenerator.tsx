import React, { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  ArrowRight,
  Code2,
  Columns3,
  Copy,
  GitBranch,
  Plus,
  Save,
  Trash2,
  Wand2,
} from "lucide-react";
import {
  DraftJoinChain,
  FolderCsvEntry,
  JoinKeySpec,
  JoinRule,
  WorkspaceConfigPayload,
} from "../types";
import { SqlAutocompleteTextarea } from "../components/SqlAutocompleteTextarea";

interface RuleGeneratorProps {
  workspace: WorkspaceConfigPayload | null;
  activeFileSet: string | null;
  folderCsvs: FolderCsvEntry[];
  onConfigReload: () => Promise<void>;
  incomingSql?: { id: number; sql: string } | null;
}

interface EditableSqlStep {
  name: string;
  group: string;
  description: string;
  save_as: string;
  join_type: string;
  left_from_output: string;
  left_file_set: string;
  left_slot: string;
  left_alias: string;
  right_file_set: string;
  right_slot: string;
  right_alias: string;
  keys: JoinKeySpec[];
  left_select_cols: string;
  right_select_cols: string;
}

const SAMPLE_SQL = `SELECT o.order_id, o.batch_id, o.item_id, o.amount, m.region, c.category, c.unit_limit
FROM orders o
LEFT JOIN order_meta m
  ON TRIM(o.order_id) = TRIM(m.order_id)
LEFT JOIN item_catalog c
  ON TRIM(o.item_id) = TRIM(c.item_id)`;

function parseCsvList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export const RuleGenerator: React.FC<RuleGeneratorProps> = ({
  workspace,
  activeFileSet,
  folderCsvs,
  onConfigReload,
  incomingSql = null,
}) => {
  const fileSetNames = useMemo(
    () => (workspace ? Object.keys(workspace.file_sets.file_sets) : []),
    [workspace]
  );
  const existingGroups = useMemo(
    () =>
      Array.from(
        new Set(
          (workspace?.join_rules ?? [])
            .map((r) => r.group?.trim() ?? "")
            .filter((g) => g.length > 0)
        )
      ).sort(),
    [workspace?.join_rules]
  );
  const preferredFs = activeFileSet || fileSetNames[0] || "";

  const sqlTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [sql, setSql] = useState<string>(SAMPLE_SQL);
  const [dialect, setDialect] = useState<"oracle" | "generic">("oracle");
  const [parsing, setParsing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);

  // Column Helper state (header-only reads, cached by file path)
  const [inspectedCsv, setInspectedCsv] = useState<FolderCsvEntry | null>(null);
  const [headersByPath, setHeadersByPath] = useState<Record<string, string[]>>(
    {}
  );
  const [loadingHeaders, setLoadingHeaders] = useState<boolean>(false);
  const [colFilter, setColFilter] = useState<string>("");
  const [colAliasPrefix, setColAliasPrefix] = useState<string>("");

  const [steps, setSteps] = useState<EditableSqlStep[]>([
    {
      name: "",
      group: "",
      description: "",
      save_as: "",
      join_type: "left",
      left_from_output: "",
      left_file_set: preferredFs,
      left_slot: "",
      left_alias: "l",
      right_file_set: preferredFs,
      right_slot: "",
      right_alias: "r",
      keys: [],
      left_select_cols: "",
      right_select_cols: "",
    },
  ]);
  const [activeStepIdx, setActiveStepIdx] = useState<number>(0);

  const ensureHeadersLoaded = async (entry: FolderCsvEntry) => {
    if (headersByPath[entry.path]) return;
    setLoadingHeaders(true);
    try {
      const cols = await invoke<string[]>("get_csv_headers", {
        filePath: entry.path,
      });
      setHeadersByPath((prev) => ({ ...prev, [entry.path]: cols }));
    } catch (err) {
      setError(`Failed reading headers from ${entry.name}: ${String(err)}`);
    } finally {
      setLoadingHeaders(false);
    }
  };

  const handleInspectCsv = async (entry: FolderCsvEntry) => {
    setInspectedCsv(entry);
    setColFilter("");
    await ensureHeadersLoaded(entry);
  };

  const insertIntoSql = (snippet: string) => {
    const el = sqlTextareaRef.current;
    if (!el) {
      setSql((prev) => (prev ? `${prev} ${snippet}` : snippet));
      return;
    }
    const start = el.selectionStart ?? sql.length;
    const end = el.selectionEnd ?? sql.length;
    const next = sql.slice(0, start) + snippet + sql.slice(end);
    setSql(next);
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + snippet.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const currentStep = steps[activeStepIdx] ?? steps[0];

  // Auto-load headers for current step's left & right slots to power Join Key autocomplete
  useEffect(() => {
    const matchLeft = folderCsvs.find(
      (f) => f.stem.toLowerCase() === currentStep.left_slot.trim().toLowerCase()
    );
    const matchRight = folderCsvs.find(
      (f) =>
        f.stem.toLowerCase() === currentStep.right_slot.trim().toLowerCase()
    );
    if (matchLeft && !headersByPath[matchLeft.path]) {
      invoke<string[]>("get_csv_headers", { filePath: matchLeft.path })
        .then((cols) =>
          setHeadersByPath((prev) => ({ ...prev, [matchLeft.path]: cols }))
        )
        .catch(() => {});
    }
    if (matchRight && !headersByPath[matchRight.path]) {
      invoke<string[]>("get_csv_headers", { filePath: matchRight.path })
        .then((cols) =>
          setHeadersByPath((prev) => ({ ...prev, [matchRight.path]: cols }))
        )
        .catch(() => {});
    }
  }, [currentStep.left_slot, currentStep.right_slot, folderCsvs, headersByPath]);

  const leftSlotColumns = useMemo(() => {
    const match = folderCsvs.find(
      (f) => f.stem.toLowerCase() === currentStep.left_slot.trim().toLowerCase()
    );
    return match ? headersByPath[match.path] ?? [] : [];
  }, [folderCsvs, currentStep.left_slot, headersByPath]);

  const rightSlotColumns = useMemo(() => {
    const match = folderCsvs.find(
      (f) =>
        f.stem.toLowerCase() === currentStep.right_slot.trim().toLowerCase()
    );
    return match ? headersByPath[match.path] ?? [] : [];
  }, [folderCsvs, currentStep.right_slot, headersByPath]);

  const inspectedColumns = useMemo(() => {
    if (!inspectedCsv) return [];
    const cols = headersByPath[inspectedCsv.path] ?? [];
    const q = colFilter.trim().toLowerCase();
    return q ? cols.filter((c) => c.toLowerCase().includes(q)) : cols;
  }, [inspectedCsv, headersByPath, colFilter]);

  const generatedRules: JoinRule[] = useMemo(
    () =>
      steps.map((st, idx) => {
        const useFromOut = st.left_from_output.trim().length > 0;
        return {
          name: st.name.trim() || `new_join_rule_step${idx + 1}`,
          group: st.group.trim() ? st.group.trim() : undefined,
          description: st.description.trim(),
          left: useFromOut
            ? {
                from_output: st.left_from_output.trim(),
                alias: st.left_alias.trim() || undefined,
              }
            : {
                file_set: st.left_file_set.trim(),
                slot: st.left_slot.trim(),
                alias: st.left_alias.trim() || undefined,
              },
          right: {
            file_set: st.right_file_set.trim(),
            slot: st.right_slot.trim(),
            alias: st.right_alias.trim() || undefined,
          },
          keys: st.keys,
          join_type: st.join_type,
          select_columns: {
            left: parseCsvList(st.left_select_cols),
            right: parseCsvList(st.right_select_cols),
          },
          precheck: {
            check_missing_columns: true,
            flag_unmatched_left_keys: true,
            flag_duplicate_right_keys: true,
            sample_limit: 25,
          },
          save_as: st.save_as.trim() ? st.save_as.trim() : null,
        };
      }),
    [steps]
  );

  const isMultiStep = steps.length > 1;
  const formattedJson = useMemo(
    () =>
      JSON.stringify(
        isMultiStep ? generatedRules : generatedRules[0],
        null,
        2
      ),
    [generatedRules, isMultiStep]
  );

  const updateCurrentStep = (patch: Partial<EditableSqlStep>) => {
    setSteps((prev) =>
      prev.map((st, idx) => (idx === activeStepIdx ? { ...st, ...patch } : st))
    );
  };

  const handleParseSql = async (sqlOverride?: string) => {
    const queryToParse = (sqlOverride ?? sql).trim();
    if (!queryToParse) return;
    setParsing(true);
    setError(null);
    setStatusMsg(null);
    try {
      const chain = await invoke<DraftJoinChain>(
        "generate_rule_chain_from_sql",
        {
          sql: queryToParse,
          dialect,
        }
      );

      const mapped: EditableSqlStep[] = chain.steps.map((draft) => ({
        name: draft.name,
        group: "",
        description: draft.description,
        save_as: draft.save_as ?? "",
        join_type: draft.join_type,
        left_from_output: draft.left_from_output ?? "",
        left_file_set:
          draft.left_file_set && fileSetNames.includes(draft.left_file_set)
            ? draft.left_file_set
            : preferredFs,
        left_slot: draft.left_slot,
        left_alias: draft.left_alias,
        right_file_set:
          draft.right_file_set && fileSetNames.includes(draft.right_file_set)
            ? draft.right_file_set
            : preferredFs,
        right_slot: draft.right_slot,
        right_alias: draft.right_alias,
        keys: draft.keys,
        left_select_cols: draft.selected_columns.left.join(", "),
        right_select_cols: draft.selected_columns.right.join(", "),
      }));

      setSteps(mapped);
      setActiveStepIdx(0);
      setWarnings(chain.warnings);
      setStatusMsg(
        mapped.length > 1
          ? `Parsed ${mapped.length + 1}-table SQL into a ${mapped.length}-step chained join pipeline.`
          : "SQL parsed into draft join rule."
      );
    } catch (err) {
      setError(String(err));
    } finally {
      setParsing(false);
    }
  };

  const lastIncomingIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!incomingSql || incomingSql.id === lastIncomingIdRef.current) return;
    lastIncomingIdRef.current = incomingSql.id;
    setSql(incomingSql.sql);
    handleParseSql(incomingSql.sql);
  }, [incomingSql]);

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(formattedJson);
      setStatusMsg("Copied rule JSON to clipboard.");
    } catch (err) {
      setError(`Failed to copy to clipboard: ${String(err)}`);
    }
  };

  const handleSave = async (
    targetFile: "join_rules.json" | "local_overrides.json"
  ) => {
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    try {
      if (isMultiStep) {
        const count = await invoke<number>("save_rule_chain", {
          configDir: workspace?.config_dir ?? null,
          rulesJson: generatedRules,
          targetFile,
        });
        await onConfigReload();
        setStatusMsg(
          `Saved ${count}-step chain (${count + 1} tables) to ${targetFile}.`
        );
      } else {
        await invoke("save_generated_rule", {
          configDir: workspace?.config_dir ?? null,
          ruleJson: generatedRules[0],
          targetFile,
        });
        await onConfigReload();
        setStatusMsg(
          `Saved rule '${generatedRules[0].name}' to ${targetFile}.`
        );
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const updateKey = (keyIdx: number, patch: Partial<JoinKeySpec>) => {
    updateCurrentStep({
      keys: currentStep.keys.map((k, i) =>
        i === keyIdx ? { ...k, ...patch } : k
      ),
    });
  };

  const addKey = () => {
    updateCurrentStep({
      keys: [
        ...currentStep.keys,
        { left: "", right: "", trim: true, case_insensitive: false },
      ],
    });
  };

  const removeKey = (keyIdx: number) => {
    updateCurrentStep({
      keys: currentStep.keys.filter((_, i) => i !== keyIdx),
    });
  };

  return (
    <div>
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <Code2 size={16} color="#38bdf8" />
              SQL-to-Join Rule Generator (2 or 3+ Tables)
            </h2>
            <div className="muted" style={{ fontSize: 12 }}>
              Supports single joins and multi-table chained joins (
              <code>FROM t1 JOIN t2 ON ... JOIN t3 ON ...</code>).
            </div>
          </div>
          <div className="row-flex">
            <select
              className="select"
              style={{ width: 160 }}
              value={dialect}
              onChange={(e) =>
                setDialect(e.target.value as "oracle" | "generic")
              }
            >
              <option value="oracle">Oracle SQL</option>
              <option value="generic">Generic SQL</option>
            </select>
            <button
              className="btn btn-primary"
              onClick={() => handleParseSql()}
              disabled={parsing}
            >
              <Wand2 size={15} />
              {parsing ? "Parsing..." : "Parse SQL"}
            </button>
          </div>
        </div>

        {folderCsvs.length > 0 && (
          <div style={{ marginBottom: 10 }}>
            <div className="field-label">
              CSV Files in Working Folder ({folderCsvs.length}) — click any file
              to inspect its columns
            </div>
            <div
              className="chip-list"
              style={{ maxHeight: 96, overflowY: "auto" }}
            >
              {folderCsvs.map((f) => {
                const isInspected = inspectedCsv?.path === f.path;
                return (
                  <button
                    key={f.path}
                    type="button"
                    className="chip"
                    style={{
                      border: isInspected
                        ? "1px solid var(--accent)"
                        : "1px solid var(--border)",
                      background: isInspected
                        ? "rgba(56, 189, 248, 0.18)"
                        : undefined,
                      color: "var(--text)",
                      cursor: "pointer",
                    }}
                    title={`Inspect columns in ${f.name}`}
                    onClick={() => handleInspectCsv(f)}
                  >
                    {f.name}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Interactive Column Helper Panel (header-only read) */}
        {inspectedCsv && (
          <div
            className="report-card"
            style={{
              marginBottom: 10,
              borderColor: "rgba(56, 189, 248, 0.45)",
              background: "rgba(56, 189, 248, 0.06)",
            }}
          >
            <div
              className="row-flex"
              style={{ justifyContent: "space-between", marginBottom: 8 }}
            >
              <div className="row-flex" style={{ gap: 8 }}>
                <Columns3 size={14} color="#38bdf8" />
                <strong className="mono" style={{ fontSize: 12 }}>
                  {inspectedCsv.name}
                </strong>
                <span className="muted" style={{ fontSize: 12 }}>
                  (
                  {loadingHeaders && !headersByPath[inspectedCsv.path]
                    ? "reading header..."
                    : `${(headersByPath[inspectedCsv.path] ?? []).length} columns`}
                  )
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => insertIntoSql(inspectedCsv.stem)}
                >
                  Insert Table
                </button>
              </div>
              <div className="row-flex" style={{ gap: 6 }}>
                <input
                  className="input mono"
                  style={{ width: 95, padding: "4px 8px", fontSize: 12 }}
                  value={colAliasPrefix}
                  onChange={(e) => setColAliasPrefix(e.target.value)}
                  placeholder="alias (t1)"
                  title="Optional table alias prefix when clicking a column (e.g. t1 -> t1.col)"
                />
                <input
                  className="input"
                  style={{ width: 160, padding: "4px 8px", fontSize: 12 }}
                  value={colFilter}
                  onChange={(e) => setColFilter(e.target.value)}
                  placeholder="Filter columns..."
                />
              </div>
            </div>

            <div
              className="chip-list"
              style={{ maxHeight: 110, overflowY: "auto" }}
            >
              {inspectedColumns.map((colName) => {
                const prefix = colAliasPrefix.trim();
                const token = prefix ? `${prefix}.${colName}` : colName;
                return (
                  <button
                    key={colName}
                    type="button"
                    className="chip"
                    style={{
                      border: "1px solid var(--border)",
                      color: "var(--text)",
                      cursor: "pointer",
                    }}
                    title={`Click to insert '${token}' into SQL`}
                    onClick={() => insertIntoSql(token)}
                  >
                    {colName}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <SqlAutocompleteTextarea
          textareaRef={sqlTextareaRef}
          rows={7}
          value={sql}
          onChange={setSql}
          onRunShortcut={() => handleParseSql()}
          folderCsvs={folderCsvs}
          placeholder="Paste or type a SELECT ... FROM t1 JOIN t2 ON ... JOIN t3 ON ... query (Ctrl+Space for suggestions, Ctrl+Enter to parse)"
        />
      </div>

      {error && <div className="alert alert-err">{error}</div>}
      {statusMsg && <div className="alert alert-ok">{statusMsg}</div>}

      {warnings.length > 0 && (
        <div className="alert alert-warn">
          <div
            className="row-flex"
            style={{ fontWeight: 600, marginBottom: 4 }}
          >
            <AlertTriangle size={15} />
            Parser Warnings ({warnings.length})
          </div>
          {warnings.map((w, i) => (
            <div key={i} style={{ fontSize: 12 }}>
              • {w}
            </div>
          ))}
        </div>
      )}

      {/* Multi-step pipeline strip & step switcher when SQL has 3+ tables */}
      {isMultiStep && (
        <div className="card" style={{ padding: 14 }}>
          <div
            className="row-flex"
            style={{ justifyContent: "space-between", marginBottom: 10 }}
          >
            <div className="row-flex" style={{ fontWeight: 700, fontSize: 13 }}>
              <GitBranch size={15} color="#38bdf8" />
              Parsed {steps.length + 1}-Table Chain ({steps.length} Steps)
            </div>
            <div className="row-flex" style={{ gap: 6 }}>
              {steps.map((st, idx) => (
                <button
                  key={idx}
                  className={`btn btn-sm ${idx === activeStepIdx ? "btn-primary" : ""}`}
                  onClick={() => setActiveStepIdx(idx)}
                >
                  Step {idx + 1}: {st.right_slot || `Table ${idx + 2}`}
                </button>
              ))}
            </div>
          </div>
          <div className="row-flex" style={{ gap: 8 }}>
            <span
              className="chip"
              style={{ border: "1px solid var(--accent)", fontWeight: 700 }}
            >
              1. {steps[0].left_slot || "Table 1"}
            </span>
            {steps.map((st, idx) => (
              <React.Fragment key={idx}>
                <span
                  className="row-flex muted"
                  style={{ gap: 4, fontSize: 11 }}
                >
                  <ArrowRight size={13} />
                  {st.join_type.toUpperCase()}
                </span>
                <span
                  className="chip"
                  style={{
                    fontWeight: 700,
                    cursor: "pointer",
                    border:
                      idx === activeStepIdx
                        ? "1px solid var(--accent)"
                        : undefined,
                  }}
                  onClick={() => setActiveStepIdx(idx)}
                >
                  {idx + 2}. {st.right_slot || `Table ${idx + 2}`}
                </span>
              </React.Fragment>
            ))}
          </div>
        </div>
      )}

      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">
              {isMultiStep
                ? `Step ${activeStepIdx + 1} of ${steps.length} Editor`
                : "Rule Editor"}
            </h3>
          </div>

          <datalist id="generator-rule-groups">
            {existingGroups.map((g) => (
              <option key={g} value={g} />
            ))}
          </datalist>

          <div className="grid-3" style={{ marginBottom: 10 }}>
            <div>
              <label className="field-label">Rule Name</label>
              <input
                className="input mono"
                value={currentStep.name}
                onChange={(e) => updateCurrentStep({ name: e.target.value })}
              />
            </div>
            <div>
              <label className="field-label">Check Group (optional)</label>
              <input
                className="input"
                list="generator-rule-groups"
                value={currentStep.group}
                onChange={(e) => {
                  const val = e.target.value;
                  // Apply group to all steps in a multi-table chain so they stay grouped together
                  if (isMultiStep) {
                    setSteps((prev) => prev.map((st) => ({ ...st, group: val })));
                  } else {
                    updateCurrentStep({ group: val });
                  }
                }}
                placeholder="e.g. Equipment Checks"
              />
            </div>
            <div>
              <label className="field-label">Join Type</label>
              <select
                className="select"
                value={currentStep.join_type}
                onChange={(e) =>
                  updateCurrentStep({ join_type: e.target.value })
                }
              >
                <option value="left">left</option>
                <option value="inner">inner</option>
                <option value="right">right</option>
                <option value="full">full</option>
                <option value="semi">semi</option>
                <option value="anti">anti</option>
              </select>
            </div>
          </div>

          <div className="grid-2" style={{ marginBottom: 10 }}>
            <div>
              <label className="field-label">Description</label>
              <input
                className="input"
                value={currentStep.description}
                onChange={(e) =>
                  updateCurrentStep({ description: e.target.value })
                }
              />
            </div>
            <div>
              <label className="field-label">Save Output As (optional)</label>
              <input
                className="input mono"
                value={currentStep.save_as}
                onChange={(e) => updateCurrentStep({ save_as: e.target.value })}
                placeholder="e.g. orders_enriched"
              />
            </div>
          </div>

          {currentStep.left_from_output.trim().length > 0 ? (
            <div className="grid-2" style={{ marginBottom: 10 }}>
              <div>
                <label className="field-label">
                  Left From Output (chained from previous step)
                </label>
                <input
                  className="input mono"
                  value={currentStep.left_from_output}
                  onChange={(e) =>
                    updateCurrentStep({ left_from_output: e.target.value })
                  }
                />
              </div>
              <div>
                <label className="field-label">Left Alias</label>
                <input
                  className="input mono"
                  value={currentStep.left_alias}
                  onChange={(e) =>
                    updateCurrentStep({ left_alias: e.target.value })
                  }
                />
              </div>
            </div>
          ) : (
            <div className="grid-3" style={{ marginBottom: 10 }}>
              <div>
                <label className="field-label">Left File Set</label>
                <input
                  className="input"
                  list="file-set-list"
                  value={currentStep.left_file_set}
                  onChange={(e) =>
                    updateCurrentStep({ left_file_set: e.target.value })
                  }
                />
              </div>
              <div>
                <label className="field-label">Left Slot</label>
                <input
                  className="input mono"
                  value={currentStep.left_slot}
                  onChange={(e) =>
                    updateCurrentStep({ left_slot: e.target.value })
                  }
                />
              </div>
              <div>
                <label className="field-label">Left Alias</label>
                <input
                  className="input mono"
                  value={currentStep.left_alias}
                  onChange={(e) =>
                    updateCurrentStep({ left_alias: e.target.value })
                  }
                />
              </div>
            </div>
          )}

          <div className="grid-3" style={{ marginBottom: 12 }}>
            <div>
              <label className="field-label">Right File Set</label>
              <input
                className="input"
                list="file-set-list"
                value={currentStep.right_file_set}
                onChange={(e) =>
                  updateCurrentStep({ right_file_set: e.target.value })
                }
              />
            </div>
            <div>
              <label className="field-label">Right Slot</label>
              <input
                className="input mono"
                value={currentStep.right_slot}
                onChange={(e) =>
                  updateCurrentStep({ right_slot: e.target.value })
                }
              />
            </div>
            <div>
              <label className="field-label">Right Alias</label>
              <input
                className="input mono"
                value={currentStep.right_alias}
                onChange={(e) =>
                  updateCurrentStep({ right_alias: e.target.value })
                }
              />
            </div>
          </div>

          <datalist id="file-set-list">
            {fileSetNames.map((n) => (
              <option key={n} value={n} />
            ))}
          </datalist>
          <datalist id="sql-left-cols">
            {leftSlotColumns.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
          <datalist id="sql-right-cols">
            {rightSlotColumns.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>

          <div style={{ marginBottom: 12 }}>
            <div
              className="row-flex"
              style={{ justifyContent: "space-between", marginBottom: 6 }}
            >
              <label className="field-label" style={{ marginBottom: 0 }}>
                Join Keys
              </label>
              <button className="btn btn-sm" onClick={addKey}>
                <Plus size={13} /> Add Key
              </button>
            </div>
            {currentStep.keys.map((k, idx) => (
              <div
                key={idx}
                className="row-flex"
                style={{ marginBottom: 6, flexWrap: "nowrap" }}
              >
                <input
                  className="input mono"
                  list="sql-left-cols"
                  value={k.left}
                  placeholder="left_col"
                  onChange={(e) => updateKey(idx, { left: e.target.value })}
                />
                <span>=</span>
                <input
                  className="input mono"
                  list="sql-right-cols"
                  value={k.right}
                  placeholder="right_col"
                  onChange={(e) => updateKey(idx, { right: e.target.value })}
                />
                <label className="row-flex" style={{ fontSize: 11, gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={k.trim}
                    onChange={(e) => updateKey(idx, { trim: e.target.checked })}
                  />
                  trim
                </label>
                <label className="row-flex" style={{ fontSize: 11, gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={k.case_insensitive}
                    onChange={(e) =>
                      updateKey(idx, { case_insensitive: e.target.checked })
                    }
                  />
                  ci
                </label>
                <button
                  className="btn btn-sm"
                  onClick={() => removeKey(idx)}
                  aria-label="Remove key"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>

          <div className="grid-2">
            <div>
              <label className="field-label">
                Select Left Columns (comma-separated)
              </label>
              <input
                className="input mono"
                value={currentStep.left_select_cols}
                onChange={(e) =>
                  updateCurrentStep({ left_select_cols: e.target.value })
                }
              />
            </div>
            <div>
              <label className="field-label">
                Select Right Columns (comma-separated)
              </label>
              <input
                className="input mono"
                value={currentStep.right_select_cols}
                onChange={(e) =>
                  updateCurrentStep({ right_select_cols: e.target.value })
                }
              />
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title">
              {isMultiStep
                ? `Live Chained JSON Preview (${steps.length} Steps)`
                : "Live JSON Preview"}
            </h3>
            <div className="row-flex">
              <button className="btn btn-sm" onClick={handleCopyJson}>
                <Copy size={13} /> Copy JSON
              </button>
            </div>
          </div>

          <div className="code-block">{formattedJson}</div>

          <div
            className="row-flex"
            style={{ justifyContent: "flex-end", marginTop: 12 }}
          >
            <button
              className="btn"
              disabled={saving}
              onClick={() => handleSave("local_overrides.json")}
            >
              <Save size={14} />{" "}
              {isMultiStep
                ? "Save Chain to local_overrides.json"
                : "Save to local_overrides.json"}
            </button>
            <button
              className="btn btn-primary"
              disabled={saving}
              onClick={() => handleSave("join_rules.json")}
            >
              <Save size={14} />{" "}
              {isMultiStep
                ? `Save Chain (${steps.length} Steps)`
                : "Save to join_rules.json"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
