import React, { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  ArrowRight,
  Code2,
  Copy,
  Download,
  FilePenLine,
  Link2,
  Plus,
  Save,
  Search,
  Trash2,
  Upload,
} from "lucide-react";
import {
  FolderCsvEntry,
  JoinEndpoint,
  JoinKeySpec,
  JoinRule,
  WorkspaceConfigPayload,
} from "../types";
import { RuleGenerator } from "./RuleGenerator";

interface RuleEditorProps {
  workspace: WorkspaceConfigPayload | null;
  activeFileSet: string | null;
  folderCsvs: FolderCsvEntry[];
  onConfigReload: () => Promise<void>;
  incomingSql?: { id: number; sql: string } | null;
}

interface EndpointDraft {
  mode: "slot" | "from_output";
  file_set: string;
  slot: string;
  from_output: string;
  alias: string;
}

interface ChainJoinStepDraft {
  join_type: string;
  file_set: string;
  slot: string;
  keys: JoinKeySpec[];
  right_select_cols: string;
}

function toEndpointDraft(ep: JoinEndpoint, defaultFs: string): EndpointDraft {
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

function parseCsvList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export const RuleEditor: React.FC<RuleEditorProps> = ({
  workspace,
  activeFileSet,
  folderCsvs,
  onConfigReload,
  incomingSql = null,
}) => {
  const rules = workspace?.join_rules ?? [];
  const fileSetNames = useMemo(
    () => (workspace ? Object.keys(workspace.file_sets.file_sets) : []),
    [workspace]
  );
  const defaultFs = activeFileSet || fileSetNames[0] || "Primary";

  const [editorMode, setEditorMode] = useState<"visual" | "sql">("visual");
  const lastIncomingSqlIdRef = useRef<number | null>(null);
  const [searchTerm, setSearchTerm] = useState("");

  // Unified Visual Rule Editor state (starts as 2-table join; optional extraChainSteps adds Table 3+)
  const [originalName, setOriginalName] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [group, setGroup] = useState("");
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
  const [extraChainSteps, setExtraChainSteps] = useState<ChainJoinStepDraft[]>(
    []
  );
  const [checkMissing, setCheckMissing] = useState(true);
  const [flagUnmatched, setFlagUnmatched] = useState(true);
  const [flagDuplicates, setFlagDuplicates] = useState(true);
  const [sampleLimit, setSampleLimit] = useState(25);
  const [sqlQuery, setSqlQuery] = useState("");
  const [passMode, setPassMode] = useState("");
  const [passThreshold, setPassThreshold] = useState(0);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  // Switch automatically to SQL Generator when arriving via "Save as Rule" from CSV Explorer
  useEffect(() => {
    if (incomingSql && incomingSql.id !== lastIncomingSqlIdRef.current) {
      lastIncomingSqlIdRef.current = incomingSql.id;
      setEditorMode("sql");
      setError(null);
      setStatusMsg(null);
    }
  }, [incomingSql]);

  const existingGroups = useMemo(
    () =>
      Array.from(
        new Set(
          rules
            .map((r) => r.group?.trim() ?? "")
            .filter((g) => g.length > 0)
        )
      ).sort(),
    [rules]
  );

  const loadRuleIntoForm = (rule: JoinRule, asCopy = false) => {
    setEditorMode("visual");
    setOriginalName(asCopy ? null : rule.name);
    setName(asCopy ? `${rule.name}_copy` : rule.name);
    setGroup(rule.group ?? "");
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
    setExtraChainSteps([]);
    setCheckMissing(rule.precheck?.check_missing_columns ?? true);
    setFlagUnmatched(rule.precheck?.flag_unmatched_left_keys ?? true);
    setFlagDuplicates(rule.precheck?.flag_duplicate_right_keys ?? true);
    setSampleLimit(rule.precheck?.sample_limit ?? 25);
    setSqlQuery(rule.sql_query ?? "");
    setPassMode(rule.pass_condition?.mode ?? "");
    setPassThreshold(rule.pass_condition?.threshold ?? 0);
    setError(null);
    setStatusMsg(asCopy ? `Duplicated '${rule.name}' as new draft.` : null);
  };

  const startNewRule = () => {
    setEditorMode("visual");
    setOriginalName(null);
    setName("");
    setGroup("");
    setDescription("");
    setJoinType("left");
    setSaveAs("");
    setSqlQuery("");
    setPassMode("");
    setPassThreshold(0);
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
    setExtraChainSteps([]);
    setCheckMissing(true);
    setFlagUnmatched(true);
    setFlagDuplicates(true);
    setSampleLimit(25);
    setError(null);
    setStatusMsg("Creating a new rule. Add more tables below if you need a 3+ table chain.");
  };

  const startChainFromRule = (parentRule: JoinRule) => {
    const outName = parentRule.save_as?.trim() || `${parentRule.name}_out`;
    setEditorMode("visual");
    setOriginalName(null);
    setName(`${parentRule.name}_next`);
    setGroup(parentRule.group ?? "");
    setDescription(`Chained step after ${parentRule.name}`);
    setJoinType("left");
    setSaveAs(`${parentRule.name}_next_out`);
    setLeft({
      mode: "from_output",
      file_set: defaultFs,
      slot: "",
      from_output: outName,
      alias: "prev",
    });
    setRight({
      mode: "slot",
      file_set: defaultFs,
      slot: "",
      from_output: "",
      alias: "next_tbl",
    });
    setKeys([{ left: "", right: "", trim: true, case_insensitive: false }]);
    setLeftCols("");
    setRightCols("");
    setExtraChainSteps([]);
    setSqlQuery("");
    setPassMode("");
    setPassThreshold(0);
    setError(null);
    setStatusMsg(
      parentRule.save_as
        ? `Chaining a new table onto output '${outName}'.`
        : `Note: set save_as='${outName}' on '${parentRule.name}' first so this step can chain from it.`
    );
  };

  const openSqlGenerator = () => {
    setEditorMode("sql");
    setError(null);
    setStatusMsg(null);
  };

  useEffect(() => {
    if (
      rules.length > 0 &&
      !originalName &&
      !name &&
      editorMode === "visual" &&
      !incomingSql
    ) {
      loadRuleIntoForm(rules[0]);
    }
  }, [rules]);

  const [selectedForGroup, setSelectedForGroup] = useState<string[]>([]);
  const [bulkGroupName, setBulkGroupName] = useState<string>("");

  const toggleRuleForGroup = (ruleName: string) => {
    setSelectedForGroup((prev) =>
      prev.includes(ruleName)
        ? prev.filter((n) => n !== ruleName)
        : [...prev, ruleName]
    );
  };

  const handleBulkAssignGroup = async (nextGroupRaw: string) => {
    if (selectedForGroup.length === 0) return;
    const trimmedGroup = nextGroupRaw.trim();
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    try {
      const targetRules = rules.filter((r) => selectedForGroup.includes(r.name));
      for (const r of targetRules) {
        const updated: JoinRule = {
          ...r,
          group: trimmedGroup ? trimmedGroup : undefined,
        };
        await invoke("upsert_join_rule", {
          configDir: workspace?.config_dir ?? null,
          originalName: r.name,
          ruleJson: updated,
          targetFile: "join_rules.json",
        });
      }
      if (originalName && selectedForGroup.includes(originalName)) {
        setGroup(trimmedGroup);
      }
      await onConfigReload();
      setStatusMsg(
        trimmedGroup
          ? `Assigned ${targetRules.length} rule(s) to group '${trimmedGroup}'.`
          : `Cleared group on ${targetRules.length} rule(s).`
      );
      setSelectedForGroup([]);
      setBulkGroupName("");
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const filteredRules = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return rules;
    return rules.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q) ||
        (r.group ?? "").toLowerCase().includes(q) ||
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

  const draftRule: JoinRule = useMemo(() => {
    const isSqlCheck = sqlQuery.trim().length > 0;
    const passCond = passMode
      ? { mode: passMode, threshold: Math.max(0, Number(passThreshold) || 0) }
      : isSqlCheck
        ? { mode: "zero_rows", threshold: 0 }
        : undefined;
    return {
      name: name.trim() || "unnamed_rule",
      group: group.trim() ? group.trim() : undefined,
      description: description.trim(),
      left: fromEndpointDraft(left),
      right: isSqlCheck ? {} : fromEndpointDraft(right),
      keys: isSqlCheck ? [] : keys,
      join_type: isSqlCheck ? "sql_check" : joinType,
      select_columns: {
        left: isSqlCheck ? [] : parseCsvList(leftCols),
        right: isSqlCheck ? [] : parseCsvList(rightCols),
      },
      precheck: {
        check_missing_columns: checkMissing,
        flag_unmatched_left_keys: flagUnmatched,
        flag_duplicate_right_keys: flagDuplicates,
        sample_limit: sampleLimit,
      },
      save_as: isSqlCheck ? null : saveAs.trim() ? saveAs.trim() : null,
      sql_query: isSqlCheck ? sqlQuery.trim() : undefined,
      pass_condition: passCond,
    };
  }, [
    name,
    group,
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
    sqlQuery,
    passMode,
    passThreshold,
  ]);

  const isMultiTableChain =
    extraChainSteps.length > 0 && sqlQuery.trim().length === 0;

  // Build ordered JoinRule[] when 1+ extra chained tables are added to the Visual Builder
  const generatedChainRules: JoinRule[] = useMemo(() => {
    if (!isMultiTableChain) return [draftRule];
    const prefix = name.trim() || "chain";
    const grp = group.trim() ? group.trim() : undefined;
    const step1Out = saveAs.trim() || `${prefix}_step1_out`;
    const baseLeftCols = parseCsvList(leftCols);
    const step1RightCols = parseCsvList(rightCols);
    let accumulatedCols =
      baseLeftCols.length > 0 && step1RightCols.length > 0
        ? [...baseLeftCols, ...step1RightCols]
        : [];

    const firstRule: JoinRule = {
      ...draftRule,
      name: `${prefix}_step1`,
      group: grp,
      description:
        description.trim() ||
        `Step 1: ${left.from_output || left.slot || "table1"} ${joinType.toUpperCase()} JOIN ${right.from_output || right.slot || "table2"}`,
      save_as: step1Out,
    };

    const restRules: JoinRule[] = extraChainSteps.map((step, idx) => {
      const stepNum = idx + 2;
      const isLast = idx === extraChainSteps.length - 1;
      const prevOut = idx === 0 ? step1Out : `${prefix}_step${idx + 1}_out`;
      const stepOut = isLast ? `${prefix}_final` : `${prefix}_step${stepNum}_out`;
      const rightSel = parseCsvList(step.right_select_cols);

      const leftSel =
        accumulatedCols.length > 0 && rightSel.length > 0
          ? [...accumulatedCols]
          : [];
      if (rightSel.length > 0 && accumulatedCols.length > 0) {
        accumulatedCols = [...accumulatedCols, ...rightSel];
      } else {
        accumulatedCols = [];
      }

      return {
        name: `${prefix}_step${stepNum}`,
        group: grp,
        description:
          description.trim() ||
          `Step ${stepNum}: ${prevOut} ${step.join_type.toUpperCase()} JOIN ${step.slot || `table${stepNum + 1}`}`,
        left: {
          from_output: prevOut,
          alias: `s${idx + 1}`,
        },
        right: {
          file_set: step.file_set.trim(),
          slot: step.slot.trim(),
          alias: `t${stepNum + 1}`,
        },
        keys: step.keys,
        join_type: step.join_type,
        select_columns: {
          left: leftSel,
          right: leftSel.length > 0 ? rightSel : [],
        },
        precheck: {
          check_missing_columns: checkMissing,
          flag_unmatched_left_keys: flagUnmatched,
          flag_duplicate_right_keys: flagDuplicates,
          sample_limit: sampleLimit,
        },
        save_as: stepOut,
      };
    });

    return [firstRule, ...restRules];
  }, [
    isMultiTableChain,
    draftRule,
    name,
    group,
    description,
    saveAs,
    left,
    right,
    joinType,
    leftCols,
    rightCols,
    extraChainSteps,
    checkMissing,
    flagUnmatched,
    flagDuplicates,
    sampleLimit,
  ]);

  const handleSaveVisual = async (
    targetFile: "join_rules.json" | "local_overrides.json"
  ) => {
    if (!name.trim()) {
      setError("Rule Name is required.");
      return;
    }

    if (isMultiTableChain) {
      for (let i = 0; i < extraChainSteps.length; i++) {
        const s = extraChainSteps[i];
        if (!s.slot.trim()) {
          setError(`Table ${i + 3} slot is required.`);
          return;
        }
        if (s.keys.some((k) => !k.left.trim() || !k.right.trim())) {
          setError(
            `Fill in both left and right join key columns for Table ${i + 3}.`
          );
          return;
        }
      }
      setSaving(true);
      setError(null);
      setStatusMsg(null);
      try {
        const count = await invoke<number>("save_rule_chain", {
          configDir: workspace?.config_dir ?? null,
          rulesJson: generatedChainRules,
          targetFile,
        });
        await onConfigReload();
        setStatusMsg(
          `Saved ${count}-step chain (${extraChainSteps.length + 2} tables) to ${targetFile}.`
        );
      } catch (err) {
        setError(String(err));
      } finally {
        setSaving(false);
      }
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

  const handleExportRules = async (
    ruleNamesToExport: string[],
    includeFileSets: boolean,
    defaultFilename: string
  ) => {
    setError(null);
    setStatusMsg(null);
    try {
      const destination = await save({
        title: includeFileSets
          ? "Export Config Bundle (file_sets + join_rules)"
          : "Export Join Rules (.json)",
        defaultPath: defaultFilename,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!destination) return;

      const savedPath = await invoke<string>("export_rules", {
        configDir: workspace?.config_dir ?? null,
        destinationPath: destination,
        ruleNames: ruleNamesToExport,
        includeFileSets,
      });
      setStatusMsg(`Exported rules to ${savedPath}`);
    } catch (err) {
      setError(`Export failed: ${String(err)}`);
    }
  };

  const handleImportConfig = async () => {
    setError(null);
    setStatusMsg(null);
    try {
      const selected = await open({
        title: "Import Rules or Config Bundle (.json)",
        multiple: false,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!selected || Array.isArray(selected)) return;

      const summary = await invoke<{
        file_sets_imported: number;
        file_sets_merged: number;
        rules_imported: number;
        rules_skipped_identical: number;
        rules_renamed_conflict: number;
        renamed_rule_names: string[];
      }>("import_config_json", {
        configDir: workspace?.config_dir ?? null,
        sourcePath: selected,
      });
      await onConfigReload();
      const parts: string[] = [];
      if (summary.file_sets_imported > 0) {
        parts.push(`${summary.file_sets_imported} new file set(s)`);
      }
      if (summary.file_sets_merged > 0) {
        parts.push(`${summary.file_sets_merged} file set(s) merged with new slots`);
      }
      if (summary.rules_imported > 0) {
        parts.push(`${summary.rules_imported} new rule(s)`);
      }
      if (summary.rules_skipped_identical > 0) {
        parts.push(`${summary.rules_skipped_identical} identical skipped`);
      }
      if (summary.rules_renamed_conflict > 0) {
        parts.push(
          `${summary.rules_renamed_conflict} conflict(s) kept alongside local copy as ${summary.renamed_rule_names.join(", ")}`
        );
      }
      setStatusMsg(
        parts.length > 0
          ? `Merged from ${selected}: ${parts.join(" · ")}`
          : `No new changes to merge from ${selected} (all items already up to date).`
      );
    } catch (err) {
      setError(`Import failed: ${String(err)}`);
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
        gridTemplateColumns: "370px minmax(0, 1fr)",
        gap: 16,
        alignItems: "start",
      }}
    >
      {/* Left Pane: Existing Rules Browser */}
      <div className="card" style={{ marginBottom: 0 }}>
        <div className="card-header" style={{ flexWrap: "wrap" }}>
          <h2 className="card-title">
            <FilePenLine size={16} color="#38bdf8" />
            Rules ({rules.length})
          </h2>
          <div className="row-flex" style={{ gap: 6 }}>
            <button
              className={`btn btn-sm ${editorMode === "visual" && !originalName ? "btn-primary" : ""}`}
              onClick={startNewRule}
              title="Create a new rule visually (2 tables, or chain 3+ tables inline)"
            >
              <Plus size={12} /> New Rule
            </button>
            <button
              className={`btn btn-sm ${editorMode === "sql" ? "btn-primary" : ""}`}
              onClick={openSqlGenerator}
              title="Generate a join rule or SQL check from a SQL query"
            >
              <Code2 size={12} /> From SQL
            </button>
          </div>
        </div>

        <div
          className="row-flex"
          style={{ marginBottom: 10, flexWrap: "nowrap" }}
        >
          <Search size={14} className="muted" />
          <input
            className="input"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Filter rules by name, group, or output..."
          />
        </div>

        {selectedForGroup.length > 0 && (
          <div
            style={{
              padding: 10,
              marginBottom: 10,
              borderRadius: 8,
              border: "1px solid var(--accent)",
              background: "rgba(56, 189, 248, 0.08)",
            }}
          >
            <div
              className="row-flex"
              style={{ justifyContent: "space-between", marginBottom: 6 }}
            >
              <span style={{ fontSize: 12, fontWeight: 600 }}>
                Group {selectedForGroup.length} selected rule(s)
              </span>
              <button
                type="button"
                className="btn btn-sm"
                style={{ fontSize: 11, padding: "2px 7px" }}
                onClick={() => setSelectedForGroup([])}
              >
                Clear Selection
              </button>
            </div>
            <div className="row-flex" style={{ gap: 6 }}>
              <input
                className="input"
                list="editor-rule-groups"
                style={{ flex: 1, fontSize: 12 }}
                value={bulkGroupName}
                onChange={(e) => setBulkGroupName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && bulkGroupName.trim()) {
                    handleBulkAssignGroup(bulkGroupName);
                  }
                }}
                placeholder="e.g. Equipment Checks"
              />
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={saving || !bulkGroupName.trim()}
                onClick={() => handleBulkAssignGroup(bulkGroupName)}
              >
                Assign
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={saving}
                onClick={() => handleBulkAssignGroup("")}
                title="Remove group from selected rules"
              >
                Ungroup
              </button>
            </div>
          </div>
        )}

        <div className="row-flex" style={{ marginBottom: 12, gap: 6 }}>
          <button
            className="btn btn-sm"
            style={{ flex: 1, justifyContent: "center" }}
            title="Import join_rules.json, file_sets.json, a single rule, or a config bundle"
            onClick={handleImportConfig}
          >
            <Upload size={12} /> Import JSON
          </button>
          <button
            className="btn btn-sm"
            style={{ flex: 1, justifyContent: "center" }}
            disabled={rules.length === 0}
            title="Export all configured join rules as join_rules.json"
            onClick={() =>
              handleExportRules([], false, "join_rules_export.json")
            }
          >
            <Download size={12} /> Export Rules
          </button>
          <button
            className="btn btn-sm"
            style={{ flex: 1, justifyContent: "center" }}
            disabled={rules.length === 0}
            title="Export file_sets + join_rules as a portable config bundle"
            onClick={() =>
              handleExportRules([], true, "tat_config_bundle.json")
            }
          >
            <Download size={12} /> Bundle
          </button>
        </div>

        {filteredRules.length === 0 ? (
          <div className="muted" style={{ fontSize: 13, padding: "12px 0" }}>
            No matching rules found. Click <strong>New Rule</strong> or{" "}
            <strong>From SQL</strong> to create one.
          </div>
        ) : (
          filteredRules.map((rule, idx) => {
            const isSelected =
              editorMode === "visual" && originalName === rule.name;
            const isCheckedForGroup = selectedForGroup.includes(rule.name);
            const isChained = Boolean(
              rule.left.from_output || rule.right.from_output
            );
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
                  marginLeft: isChained ? 14 : 0,
                  borderLeft: isChained
                    ? "3px solid var(--accent)"
                    : undefined,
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
                  <span className="row-flex" style={{ gap: 7 }}>
                    <input
                      type="checkbox"
                      checked={isCheckedForGroup}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => toggleRuleForGroup(rule.name)}
                      title="Select rule to assign a Check Group"
                    />
                    <span className="mono" style={{ fontWeight: 700 }}>
                      {isChained ? "↳ " : ""}
                      {idx + 1}. {rule.name}
                    </span>
                  </span>
                  <span className="badge badge-ok">
                    {rule.join_type.toUpperCase()}
                  </span>
                </div>
                {rule.group && (
                  <div style={{ marginBottom: 4 }}>
                    <span
                      className="chip"
                      style={{
                        border: "1px solid rgba(56, 189, 248, 0.45)",
                        color: "#38bdf8",
                      }}
                    >
                      Group: {rule.group}
                    </span>
                  </div>
                )}
                {rule.description && (
                  <div
                    className="muted"
                    style={{ fontSize: 12, marginBottom: 4 }}
                  >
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
                  <div className="row-flex" style={{ gap: 5 }}>
                    <button
                      className="btn btn-sm"
                      title="Chain another table onto this rule's output"
                      onClick={() => startChainFromRule(rule)}
                    >
                      <Link2 size={12} />
                    </button>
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

      {/* Right Pane: Visual Rule Builder OR SQL Rule Generator */}
      <div>
        {editorMode === "visual" && error && (
          <div className="alert alert-err">{error}</div>
        )}
        {editorMode === "visual" && statusMsg && (
          <div className="alert alert-ok">{statusMsg}</div>
        )}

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

        {editorMode === "sql" ? (
          <RuleGenerator
            workspace={workspace}
            activeFileSet={activeFileSet}
            folderCsvs={folderCsvs}
            onConfigReload={onConfigReload}
            incomingSql={incomingSql}
          />
        ) : (
          <div className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">
                  {isMultiTableChain
                    ? `Multi-Table Join Chain (${extraChainSteps.length + 2} Tables)`
                    : originalName
                      ? `Editing Rule: ${originalName}`
                      : "New Join Rule"}
                </h2>
                <div className="muted" style={{ fontSize: 12 }}>
                  {isMultiTableChain
                    ? "Saves ordered save_as → from_output steps automatically. Remove extra tables to save as a single 2-table rule."
                    : "Start with 2 tables (or click Add Another Table below to chain 3+ tables). Missing slots auto-register in config/file_sets.json."}
                </div>
              </div>
              <div className="row-flex">
                {originalName && !isMultiTableChain && (
                  <>
                    <button
                      className="btn btn-sm"
                      disabled={saving}
                      title="Export only this rule as JSON"
                      onClick={() =>
                        handleExportRules(
                          [originalName],
                          false,
                          `${originalName}.json`
                        )
                      }
                    >
                      <Download size={14} /> Export
                    </button>
                    <button
                      className="btn btn-sm"
                      disabled={saving}
                      onClick={() => handleDelete(originalName)}
                    >
                      <Trash2 size={14} /> Delete
                    </button>
                  </>
                )}
                <button
                  className="btn btn-sm"
                  disabled={saving}
                  onClick={() => handleSaveVisual("local_overrides.json")}
                >
                  <Save size={14} />{" "}
                  {isMultiTableChain
                    ? `Save Chain to local_overrides.json`
                    : "Save to local_overrides.json"}
                </button>
                <button
                  className="btn btn-sm btn-primary"
                  disabled={saving}
                  onClick={() => handleSaveVisual("join_rules.json")}
                >
                  <Save size={14} />{" "}
                  {isMultiTableChain
                    ? `Save Chain (${generatedChainRules.length} Steps)`
                    : "Save to join_rules.json"}
                </button>
              </div>
            </div>

            {isMultiTableChain && (
              <div
                className="report-card"
                style={{
                  marginBottom: 12,
                  display: "flex",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 8,
                }}
              >
                <span
                  className="chip"
                  style={{
                    border: "1px solid var(--accent)",
                    fontWeight: 700,
                  }}
                >
                  1. {left.from_output || left.slot || "Table 1"}
                </span>
                <span
                  className="row-flex muted"
                  style={{ gap: 4, fontSize: 11 }}
                >
                  <ArrowRight size={13} />
                  {joinType.toUpperCase()}
                </span>
                <span className="chip" style={{ fontWeight: 700 }}>
                  2. {right.from_output || right.slot || "Table 2"}
                </span>
                {extraChainSteps.map((st, idx) => (
                  <React.Fragment key={idx}>
                    <span
                      className="row-flex muted"
                      style={{ gap: 4, fontSize: 11 }}
                    >
                      <ArrowRight size={13} />
                      {st.join_type.toUpperCase()}
                    </span>
                    <span className="chip" style={{ fontWeight: 700 }}>
                      {idx + 3}. {st.slot || `Table ${idx + 3}`}
                    </span>
                  </React.Fragment>
                ))}
              </div>
            )}

            <datalist id="editor-rule-groups">
              {existingGroups.map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>

            <div className="grid-3" style={{ marginBottom: 10 }}>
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
                <label className="field-label">Check Group (optional)</label>
                <input
                  className="input"
                  list="editor-rule-groups"
                  value={group}
                  onChange={(e) => setGroup(e.target.value)}
                  placeholder="e.g. Equipment Checks"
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
                <label className="field-label">
                  Save Output As (for chaining)
                </label>
                <input
                  className="input mono"
                  value={saveAs}
                  onChange={(e) => setSaveAs(e.target.value)}
                  placeholder="optional, e.g. step1_out"
                />
              </div>
            </div>

            {renderEndpointEditor(
              "Left Input",
              left,
              setLeft,
              "editor-left-slots"
            )}
            {renderEndpointEditor(
              "Right Input",
              right,
              setRight,
              "editor-right-slots"
            )}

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
                      {
                        left: "",
                        right: "",
                        trim: true,
                        case_insensitive: false,
                      },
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
                            i === idx
                              ? { ...item, trim: e.target.checked }
                              : item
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

            {/* Optional inline Table 3+ chained joins */}
            {sqlQuery.trim().length === 0 && (
              <>
                {extraChainSteps.map((step, idx) => {
                  const tableNum = idx + 3;
                  const stepSlotListId = `unified-chain-slots-${idx}`;
                  const stepSlots = slotsForFileSet(step.file_set);
                  return (
                    <div
                      key={idx}
                      className="report-card"
                      style={{
                        marginBottom: 12,
                        borderLeft: "3px solid var(--accent)",
                      }}
                    >
                      <div
                        className="row-flex"
                        style={{
                          justifyContent: "space-between",
                          marginBottom: 8,
                        }}
                      >
                        <div
                          className="field-label"
                          style={{ marginBottom: 0, color: "var(--text)" }}
                        >
                          Step {idx + 2} → Chain Table {tableNum}
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            setExtraChainSteps((prev) =>
                              prev.filter((_, i) => i !== idx)
                            )
                          }
                        >
                          <Trash2 size={12} /> Remove Table
                        </button>
                      </div>

                      <div className="grid-3" style={{ marginBottom: 10 }}>
                        <div>
                          <label className="field-label">Join Type</label>
                          <select
                            className="select"
                            value={step.join_type}
                            onChange={(e) =>
                              setExtraChainSteps((prev) =>
                                prev.map((item, i) =>
                                  i === idx
                                    ? { ...item, join_type: e.target.value }
                                    : item
                                )
                              )
                            }
                          >
                            <option value="left">left</option>
                            <option value="inner">inner</option>
                            <option value="anti">anti</option>
                            <option value="semi">semi</option>
                            <option value="right">right</option>
                            <option value="full">full</option>
                          </select>
                        </div>
                        <div>
                          <label className="field-label">File Set</label>
                          <input
                            className="input"
                            list="editor-file-sets"
                            value={step.file_set}
                            onChange={(e) =>
                              setExtraChainSteps((prev) =>
                                prev.map((item, i) =>
                                  i === idx
                                    ? { ...item, file_set: e.target.value }
                                    : item
                                )
                              )
                            }
                          />
                        </div>
                        <div>
                          <label className="field-label">Slot / CSV</label>
                          <input
                            className="input mono"
                            list={stepSlotListId}
                            value={step.slot}
                            onChange={(e) =>
                              setExtraChainSteps((prev) =>
                                prev.map((item, i) =>
                                  i === idx
                                    ? { ...item, slot: e.target.value }
                                    : item
                                )
                              )
                            }
                            placeholder={`e.g. table_${tableNum}`}
                          />
                          <datalist id={stepSlotListId}>
                            {stepSlots.map((s) => (
                              <option key={s} value={s} />
                            ))}
                          </datalist>
                        </div>
                      </div>

                      <div style={{ marginBottom: 8 }}>
                        <div
                          className="row-flex"
                          style={{
                            justifyContent: "space-between",
                            marginBottom: 4,
                          }}
                        >
                          <label
                            className="field-label"
                            style={{ marginBottom: 0 }}
                          >
                            Join Keys (Previous Result = Table {tableNum})
                          </label>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              setExtraChainSteps((prev) =>
                                prev.map((item, i) =>
                                  i === idx
                                    ? {
                                        ...item,
                                        keys: [
                                          ...item.keys,
                                          {
                                            left: "",
                                            right: "",
                                            trim: true,
                                            case_insensitive: false,
                                          },
                                        ],
                                      }
                                    : item
                                )
                              )
                            }
                          >
                            <Plus size={12} /> Add Key
                          </button>
                        </div>

                        {step.keys.map((k, kIdx) => (
                          <div
                            key={kIdx}
                            className="row-flex"
                            style={{ marginBottom: 6, flexWrap: "nowrap" }}
                          >
                            <input
                              className="input mono"
                              value={k.left}
                              placeholder="left_col"
                              onChange={(e) =>
                                setExtraChainSteps((prev) =>
                                  prev.map((item, i) =>
                                    i === idx
                                      ? {
                                          ...item,
                                          keys: item.keys.map((kk, ki) =>
                                            ki === kIdx
                                              ? { ...kk, left: e.target.value }
                                              : kk
                                          ),
                                        }
                                      : item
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
                                setExtraChainSteps((prev) =>
                                  prev.map((item, i) =>
                                    i === idx
                                      ? {
                                          ...item,
                                          keys: item.keys.map((kk, ki) =>
                                            ki === kIdx
                                              ? { ...kk, right: e.target.value }
                                              : kk
                                          ),
                                        }
                                      : item
                                  )
                                )
                              }
                            />
                            <label
                              className="row-flex"
                              style={{ fontSize: 11, gap: 4 }}
                            >
                              <input
                                type="checkbox"
                                checked={k.trim}
                                onChange={(e) =>
                                  setExtraChainSteps((prev) =>
                                    prev.map((item, i) =>
                                      i === idx
                                        ? {
                                            ...item,
                                            keys: item.keys.map((kk, ki) =>
                                              ki === kIdx
                                                ? {
                                                    ...kk,
                                                    trim: e.target.checked,
                                                  }
                                                : kk
                                            ),
                                          }
                                        : item
                                    )
                                  )
                                }
                              />
                              trim
                            </label>
                            <label
                              className="row-flex"
                              style={{ fontSize: 11, gap: 4 }}
                            >
                              <input
                                type="checkbox"
                                checked={k.case_insensitive}
                                onChange={(e) =>
                                  setExtraChainSteps((prev) =>
                                    prev.map((item, i) =>
                                      i === idx
                                        ? {
                                            ...item,
                                            keys: item.keys.map((kk, ki) =>
                                              ki === kIdx
                                                ? {
                                                    ...kk,
                                                    case_insensitive:
                                                      e.target.checked,
                                                  }
                                                : kk
                                            ),
                                          }
                                        : item
                                    )
                                  )
                                }
                              />
                              ci
                            </label>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={step.keys.length <= 1}
                              onClick={() =>
                                setExtraChainSteps((prev) =>
                                  prev.map((item, i) =>
                                    i === idx
                                      ? {
                                          ...item,
                                          keys: item.keys.filter(
                                            (_, ki) => ki !== kIdx
                                          ),
                                        }
                                      : item
                                  )
                                )
                              }
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        ))}
                      </div>

                      <div>
                        <label className="field-label">
                          Keep Columns from Table {tableNum} (blank = all
                          columns)
                        </label>
                        <input
                          className="input mono"
                          value={step.right_select_cols}
                          onChange={(e) =>
                            setExtraChainSteps((prev) =>
                              prev.map((item, i) =>
                                i === idx
                                  ? {
                                      ...item,
                                      right_select_cols: e.target.value,
                                    }
                                  : item
                              )
                            )
                          }
                          placeholder="optional: colA, colB"
                        />
                      </div>
                    </div>
                  );
                })}

                <div style={{ marginBottom: 12 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() =>
                      setExtraChainSteps((prev) => [
                        ...prev,
                        {
                          join_type: "left",
                          file_set: defaultFs,
                          slot: "",
                          keys: [
                            {
                              left: "",
                              right: "",
                              trim: true,
                              case_insensitive: false,
                            },
                          ],
                          right_select_cols: "",
                        },
                      ])
                    }
                  >
                    <Plus size={13} /> Add Another Table (Table{" "}
                    {extraChainSteps.length + 3})
                  </button>
                </div>
              </>
            )}

            <div className="report-card" style={{ marginBottom: 12 }}>
              <div className="field-label">
                Pre-Analysis Checks &amp; Pass / Fail Condition
              </div>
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

              <div className="grid-2" style={{ marginTop: 10, alignItems: "end" }}>
                <div>
                  <label className="field-label">
                    Pass / Fail Condition{" "}
                    {sqlQuery.trim().length > 0
                      ? "(SQL Result Rows)"
                      : "(Unmatched Left Keys)"}
                  </label>
                  <select
                    className="select"
                    value={passMode}
                    onChange={(e) => setPassMode(e.target.value)}
                  >
                    <option value="">
                      Default (0 unmatched / 0 SQL rows)
                    </option>
                    <option value="zero_rows">
                      Pass when count == 0 (fail if any rows found)
                    </option>
                    <option value="non_empty">
                      Pass when count &gt; 0 (must return rows)
                    </option>
                    <option value="lte">Pass when count &lt;= threshold</option>
                    <option value="gte">Pass when count &gt;= threshold</option>
                    <option value="eq">Pass when count == threshold</option>
                    <option value="lt">Pass when count &lt; threshold</option>
                    <option value="gt">Pass when count &gt; threshold</option>
                  </select>
                </div>
                {["eq", "lte", "gte", "lt", "gt"].includes(passMode) && (
                  <div>
                    <label className="field-label">Threshold</label>
                    <input
                      type="number"
                      className="input mono"
                      min={0}
                      value={passThreshold}
                      onChange={(e) =>
                        setPassThreshold(
                          Math.max(0, Number(e.target.value) || 0)
                        )
                      }
                    />
                  </div>
                )}
              </div>

              <div style={{ marginTop: 10 }}>
                <label className="field-label">
                  SQL Check Query (optional — leave blank for standard Join
                  Rule; fill for single-table or custom SQL checks)
                </label>
                <textarea
                  className="textarea mono"
                  rows={3}
                  value={sqlQuery}
                  onChange={(e) => setSqlQuery(e.target.value)}
                  placeholder="e.g. SELECT * FROM equipment WHERE capacity <= 0"
                />
              </div>
            </div>

            <div>
              <div className="field-label">
                {isMultiTableChain
                  ? `Live Chained Rules JSON Preview (${generatedChainRules.length} steps)`
                  : "Live JSON Preview"}
              </div>
              <div className="code-block" style={{ maxHeight: 220 }}>
                {JSON.stringify(
                  isMultiTableChain ? generatedChainRules : draftRule,
                  null,
                  2
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
