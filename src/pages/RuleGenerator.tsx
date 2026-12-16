import React, { useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  Code2,
  Copy,
  Plus,
  Save,
  Trash2,
  Wand2,
} from "lucide-react";
import {
  DraftJoinRule,
  FolderCsvEntry,
  JoinKeySpec,
  JoinRule,
  WorkspaceConfigPayload,
} from "../types";

interface RuleGeneratorProps {
  workspace: WorkspaceConfigPayload | null;
  folderCsvs: FolderCsvEntry[];
  onConfigReload: () => Promise<void>;
}

const SAMPLE_SQL = `SELECT o.order_id, o.batch_id, o.item_id, o.amount, c.category, c.unit_limit
FROM orders o
LEFT JOIN item_catalog c
  ON TRIM(o.item_id) = TRIM(c.item_id)`;

export const RuleGenerator: React.FC<RuleGeneratorProps> = ({
  workspace,
  folderCsvs,
  onConfigReload,
}) => {
  const fileSetNames = useMemo(
    () => (workspace ? Object.keys(workspace.file_sets.file_sets) : []),
    [workspace]
  );

  const [sql, setSql] = useState<string>(SAMPLE_SQL);
  const [dialect, setDialect] = useState<"oracle" | "generic">("oracle");
  const [parsing, setParsing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const [ruleName, setRuleName] = useState<string>("");
  const [description, setDescription] = useState<string>("");
  const [saveAs, setSaveAs] = useState<string>("");
  const [joinType, setJoinType] = useState<string>("left");
  const [leftFileSet, setLeftFileSet] = useState<string>(
    fileSetNames[0] ?? ""
  );
  const [leftSlot, setLeftSlot] = useState<string>("");
  const [leftAlias, setLeftAlias] = useState<string>("l");
  const [rightFileSet, setRightFileSet] = useState<string>(
    fileSetNames[fileSetNames.length - 1] ?? ""
  );
  const [rightSlot, setRightSlot] = useState<string>("");
  const [rightAlias, setRightAlias] = useState<string>("r");
  const [keys, setKeys] = useState<JoinKeySpec[]>([]);
  const [leftSelectCols, setLeftSelectCols] = useState<string>("");
  const [rightSelectCols, setRightSelectCols] = useState<string>("");
  const [warnings, setWarnings] = useState<string[]>([]);

  const parseCsvList = (raw: string): string[] =>
    raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

  const generatedRule: JoinRule = useMemo(
    () => ({
      name: ruleName || "new_join_rule",
      description,
      left: {
        file_set: leftFileSet,
        slot: leftSlot,
        alias: leftAlias || undefined,
      },
      right: {
        file_set: rightFileSet,
        slot: rightSlot,
        alias: rightAlias || undefined,
      },
      keys,
      join_type: joinType,
      select_columns: {
        left: parseCsvList(leftSelectCols),
        right: parseCsvList(rightSelectCols),
      },
      precheck: {
        check_missing_columns: true,
        flag_unmatched_left_keys: true,
        flag_duplicate_right_keys: true,
        sample_limit: 25,
      },
      save_as: saveAs.trim() ? saveAs.trim() : null,
    }),
    [
      ruleName,
      description,
      leftFileSet,
      leftSlot,
      leftAlias,
      rightFileSet,
      rightSlot,
      rightAlias,
      keys,
      joinType,
      leftSelectCols,
      rightSelectCols,
      saveAs,
    ]
  );

  const formattedJson = useMemo(
    () => JSON.stringify(generatedRule, null, 2),
    [generatedRule]
  );

  const handleParseSql = async () => {
    setParsing(true);
    setError(null);
    setStatusMsg(null);
    try {
      const draft = await invoke<DraftJoinRule>("generate_rule_from_sql", {
        sql,
        dialect,
      });
      setRuleName(draft.name);
      setDescription(draft.description);
      setLeftAlias(draft.left_alias);
      setRightAlias(draft.right_alias);
      setLeftFileSet(
        fileSetNames.includes(draft.left_file_set)
          ? draft.left_file_set
          : fileSetNames[0] ?? draft.left_file_set
      );
      setLeftSlot(draft.left_slot);
      setRightFileSet(
        fileSetNames.includes(draft.right_file_set)
          ? draft.right_file_set
          : fileSetNames[fileSetNames.length - 1] ?? draft.right_file_set
      );
      setRightSlot(draft.right_slot);
      setKeys(draft.keys);
      setJoinType(draft.join_type);
      setLeftSelectCols(draft.selected_columns.left.join(", "));
      setRightSelectCols(draft.selected_columns.right.join(", "));
      setWarnings(draft.warnings);
      setStatusMsg("SQL parsed into draft join rule.");
    } catch (err) {
      setError(String(err));
    } finally {
      setParsing(false);
    }
  };

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(formattedJson);
      setStatusMsg("Copied rule JSON to clipboard.");
    } catch (err) {
      setError(`Failed to copy to clipboard: ${String(err)}`);
    }
  };

  const handleSaveRule = async (
    targetFile: "join_rules.json" | "local_overrides.json"
  ) => {
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    try {
      await invoke("save_generated_rule", {
        configDir: workspace?.config_dir ?? null,
        ruleJson: generatedRule,
        targetFile,
      });
      await onConfigReload();
      setStatusMsg(`Saved rule '${generatedRule.name}' to ${targetFile}.`);
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const updateKey = (idx: number, patch: Partial<JoinKeySpec>) => {
    setKeys((prev) => prev.map((k, i) => (i === idx ? { ...k, ...patch } : k)));
  };

  const addKey = () => {
    setKeys((prev) => [
      ...prev,
      { left: "", right: "", trim: true, case_insensitive: false },
    ]);
  };

  const removeKey = (idx: number) => {
    setKeys((prev) => prev.filter((_, i) => i !== idx));
  };

  return (
    <div>
      <div className="card">
        <div className="card-header">
          <h2 className="card-title">
            <Code2 size={16} color="#38bdf8" />
            SQL-to-Join Rule Generator
          </h2>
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
              onClick={handleParseSql}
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
              CSV Files in Working Folder ({folderCsvs.length}) — click to copy table name
            </div>
            <div className="chip-list">
              {folderCsvs.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  className="chip"
                  style={{
                    border: "1px solid var(--border)",
                    color: "var(--text)",
                    cursor: "pointer",
                  }}
                  title={`Click to copy '${f.stem}' (${f.path})`}
                  onClick={() => {
                    navigator.clipboard?.writeText(f.stem).catch(() => {});
                    setStatusMsg(`Copied table name '${f.stem}' to clipboard.`);
                  }}
                >
                  {f.name}
                </button>
              ))}
            </div>
          </div>
        )}

        <textarea
          className="textarea"
          rows={6}
          value={sql}
          onChange={(e) => setSql(e.target.value)}
          placeholder="Paste a SELECT ... JOIN ... ON ... query here"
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

      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Rule Editor</h3>
          </div>

          <div className="grid-2" style={{ marginBottom: 10 }}>
            <div>
              <label className="field-label">Rule Name</label>
              <input
                className="input mono"
                value={ruleName}
                onChange={(e) => setRuleName(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label">Join Type</label>
              <select
                className="select"
                value={joinType}
                onChange={(e) => setJoinType(e.target.value)}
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
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label">Save Output As (optional)</label>
              <input
                className="input mono"
                value={saveAs}
                onChange={(e) => setSaveAs(e.target.value)}
                placeholder="e.g. orders_enriched"
              />
            </div>
          </div>

          <div className="grid-3" style={{ marginBottom: 10 }}>
            <div>
              <label className="field-label">Left File Set</label>
              <input
                className="input"
                list="file-set-list"
                value={leftFileSet}
                onChange={(e) => setLeftFileSet(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label">Left Slot</label>
              <input
                className="input mono"
                value={leftSlot}
                onChange={(e) => setLeftSlot(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label">Left Alias</label>
              <input
                className="input mono"
                value={leftAlias}
                onChange={(e) => setLeftAlias(e.target.value)}
              />
            </div>
          </div>

          <div className="grid-3" style={{ marginBottom: 12 }}>
            <div>
              <label className="field-label">Right File Set</label>
              <input
                className="input"
                list="file-set-list"
                value={rightFileSet}
                onChange={(e) => setRightFileSet(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label">Right Slot</label>
              <input
                className="input mono"
                value={rightSlot}
                onChange={(e) => setRightSlot(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label">Right Alias</label>
              <input
                className="input mono"
                value={rightAlias}
                onChange={(e) => setRightAlias(e.target.value)}
              />
            </div>
          </div>

          <datalist id="file-set-list">
            {fileSetNames.map((n) => (
              <option key={n} value={n} />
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
                  onChange={(e) => updateKey(idx, { left: e.target.value })}
                />
                <span>=</span>
                <input
                  className="input mono"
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
              <label className="field-label">Select Left Columns (comma-separated)</label>
              <input
                className="input mono"
                value={leftSelectCols}
                onChange={(e) => setLeftSelectCols(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label">Select Right Columns (comma-separated)</label>
              <input
                className="input mono"
                value={rightSelectCols}
                onChange={(e) => setRightSelectCols(e.target.value)}
              />
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Live JSON Preview</h3>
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
              onClick={() => handleSaveRule("local_overrides.json")}
            >
              <Save size={14} /> Save to local_overrides.json
            </button>
            <button
              className="btn btn-primary"
              disabled={saving}
              onClick={() => handleSaveRule("join_rules.json")}
            >
              <Save size={14} /> Save to join_rules.json
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
