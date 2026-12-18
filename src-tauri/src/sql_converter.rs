use crate::config::{
    resolve_config_dir, JoinKeySpec, JoinRule, JoinRulesFile, LocalOverridesFile, PassCondition,
};
use serde::{Deserialize, Serialize};
use sqlparser::ast::{
    BinaryOperator, Expr as SqlExpr, FunctionArg, FunctionArgExpr, FunctionArguments, JoinConstraint,
    JoinOperator, SelectItem, SetExpr, Statement, TableFactor,
};
use sqlparser::dialect::{Dialect, GenericDialect};
use sqlparser::parser::Parser;
use std::fs;

/// Oracle SQL dialect supporting Oracle-style identifiers (`$`, `#`, `_`),
/// double-quoted identifiers, and `CONNECT BY` syntax.
#[derive(Debug, Default)]
pub struct OracleDialect;

impl Dialect for OracleDialect {
    fn is_identifier_start(&self, ch: char) -> bool {
        ch.is_ascii_alphabetic() || ch == '_'
    }

    fn is_identifier_part(&self, ch: char) -> bool {
        ch.is_ascii_alphanumeric() || matches!(ch, '_' | '$' | '#')
    }

    fn is_delimited_identifier_start(&self, ch: char) -> bool {
        ch == '"'
    }

    fn supports_connect_by(&self) -> bool {
        true
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DraftSelectedColumns {
    pub left: Vec<String>,
    pub right: Vec<String>,
    pub unqualified: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DraftJoinRule {
    pub name: String,
    pub description: String,
    pub left_alias: String,
    pub right_alias: String,
    pub left_file_set: String,
    pub left_slot: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left_from_output: Option<String>,
    pub right_file_set: String,
    pub right_slot: String,
    pub keys: Vec<JoinKeySpec>,
    pub join_type: String,
    pub selected_columns: DraftSelectedColumns,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub save_as: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sql_query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pass_condition: Option<PassCondition>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DraftJoinChain {
    pub chain_name: String,
    pub steps: Vec<DraftJoinRule>,
    pub warnings: Vec<String>,
}

fn table_factor_name_and_alias(
    factor: &TableFactor,
    warnings: &mut Vec<String>,
) -> (String, String) {
    match factor {
        TableFactor::Table { name, alias, .. } => {
            let table_name = if name.0.len() >= 2
                && name
                    .0
                    .last()
                    .map(|i| i.value.eq_ignore_ascii_case("csv"))
                    .unwrap_or(false)
            {
                name.0[name.0.len() - 2].value.clone()
            } else {
                name.0
                    .last()
                    .map(|ident| ident.value.clone())
                    .unwrap_or_else(|| "table".to_string())
            };
            let alias_name = alias
                .as_ref()
                .map(|a| a.name.value.clone())
                .unwrap_or_else(|| table_name.clone());
            (table_name, alias_name)
        }
        TableFactor::Derived { alias, .. } => {
            warnings.push(
                "Subquery / derived table detected in FROM/JOIN clause; map it manually to a slot or from_output."
                    .to_string(),
            );
            let alias_name = alias
                .as_ref()
                .map(|a| a.name.value.clone())
                .unwrap_or_else(|| "subquery".to_string());
            (alias_name.clone(), alias_name)
        }
        other => {
            warnings.push(format!("Unsupported table factor construct: {}", other));
            ("unknown".to_string(), "unknown".to_string())
        }
    }
}

fn map_join_operator(op: &JoinOperator, warnings: &mut Vec<String>) -> String {
    match op {
        JoinOperator::Inner(_) => "inner".to_string(),
        JoinOperator::LeftOuter(_) => "left".to_string(),
        JoinOperator::RightOuter(_) => "right".to_string(),
        JoinOperator::FullOuter(_) => "full".to_string(),
        JoinOperator::LeftSemi(_) => "semi".to_string(),
        JoinOperator::LeftAnti(_) => "anti".to_string(),
        other => {
            warnings.push(format!(
                "Join operator '{:?}' mapped to 'left'; verify join_type manually.",
                other
            ));
            "left".to_string()
        }
    }
}

#[derive(Debug, Default)]
struct ExtractedColumnRef {
    qualifier: Option<String>,
    column: String,
    trim: bool,
    case_insensitive: bool,
}

fn extract_column_ref(expr: &SqlExpr, warnings: &mut Vec<String>) -> Option<ExtractedColumnRef> {
    match expr {
        SqlExpr::Identifier(ident) => Some(ExtractedColumnRef {
            qualifier: None,
            column: ident.value.clone(),
            trim: false,
            case_insensitive: false,
        }),
        SqlExpr::CompoundIdentifier(idents) if idents.len() >= 2 => Some(ExtractedColumnRef {
            qualifier: Some(idents[idents.len() - 2].value.clone()),
            column: idents[idents.len() - 1].value.clone(),
            trim: false,
            case_insensitive: false,
        }),
        SqlExpr::Nested(inner) => extract_column_ref(inner, warnings),
        SqlExpr::Trim { expr: inner, .. } => {
            let mut extracted = extract_column_ref(inner, warnings)?;
            extracted.trim = true;
            Some(extracted)
        }
        SqlExpr::Function(func) => {
            let fn_name = func
                .name
                .0
                .last()
                .map(|i| i.value.to_ascii_uppercase())
                .unwrap_or_default();
            let first_arg = match &func.args {
                FunctionArguments::List(list) => list.args.first().and_then(|a| match a {
                    FunctionArg::Unnamed(FunctionArgExpr::Expr(e)) => Some(e),
                    _ => None,
                }),
                _ => None,
            };
            match fn_name.as_str() {
                "TRIM" | "LTRIM" | "RTRIM" => {
                    let mut extracted = extract_column_ref(first_arg?, warnings)?;
                    extracted.trim = true;
                    Some(extracted)
                }
                "LOWER" | "UPPER" => {
                    let mut extracted = extract_column_ref(first_arg?, warnings)?;
                    extracted.case_insensitive = true;
                    Some(extracted)
                }
                _ => {
                    warnings.push(format!(
                        "Unsupported function '{}' in JOIN ON expression: {}",
                        fn_name, expr
                    ));
                    None
                }
            }
        }
        other => {
            warnings.push(format!("Unsupported expression in JOIN ON clause: {}", other));
            None
        }
    }
}

fn extract_on_keys(
    expr: &SqlExpr,
    left_aliases: &[String],
    right_alias: &str,
    keys: &mut Vec<JoinKeySpec>,
    warnings: &mut Vec<String>,
) {
    match expr {
        SqlExpr::Nested(inner) => {
            extract_on_keys(inner, left_aliases, right_alias, keys, warnings);
        }
        SqlExpr::BinaryOp { left, op, right } => match op {
            BinaryOperator::And => {
                extract_on_keys(left, left_aliases, right_alias, keys, warnings);
                extract_on_keys(right, left_aliases, right_alias, keys, warnings);
            }
            BinaryOperator::Or => {
                warnings.push(format!(
                    "OR condition in JOIN ON is not supported by TatCsvAnalyser join rules: {}",
                    expr
                ));
            }
            BinaryOperator::Eq => {
                let l_ref = extract_column_ref(left, warnings);
                let r_ref = extract_column_ref(right, warnings);
                if let (Some(l), Some(r)) = (l_ref, r_ref) {
                    let trim = l.trim || r.trim;
                    let case_insensitive = l.case_insensitive || r.case_insensitive;

                    let l_is_right = l
                        .qualifier
                        .as_deref()
                        .map(|q| q.eq_ignore_ascii_case(right_alias))
                        .unwrap_or(false);
                    let r_is_left = r
                        .qualifier
                        .as_deref()
                        .map(|q| left_aliases.iter().any(|a| a.eq_ignore_ascii_case(q)))
                        .unwrap_or(false);

                    if l_is_right && r_is_left {
                        keys.push(JoinKeySpec {
                            left: r.column,
                            right: l.column,
                            trim,
                            case_insensitive,
                        });
                    } else {
                        keys.push(JoinKeySpec {
                            left: l.column,
                            right: r.column,
                            trim,
                            case_insensitive,
                        });
                    }
                }
            }
            other_op => {
                warnings.push(format!(
                    "Non-equality join predicate ({}) cannot be mapped directly: {}",
                    other_op, expr
                ));
            }
        },
        other => {
            warnings.push(format!("Unsupported JOIN ON predicate: {}", other));
        }
    }
}

/// Parses a single-join `SELECT ... JOIN ... ON ...` SQL statement into a `DraftJoinRule`.
pub fn generate_rule_from_sql_impl(sql: &str, dialect: &str) -> Result<DraftJoinRule, String> {
    let chain = generate_rule_chain_from_sql_impl(sql, dialect)?;
    let mut first = chain
        .steps
        .into_iter()
        .next()
        .ok_or_else(|| "No join steps extracted from SQL.".to_string())?;
    first.warnings = chain.warnings;
    Ok(first)
}

/// Parses a 2-table or multi-table (3+) `SELECT ... FROM t1 JOIN t2 ON ... JOIN t3 ON ...`
/// SQL query (Oracle or Generic dialect) into a chained `DraftJoinChain`.
pub fn generate_rule_chain_from_sql_impl(
    sql: &str,
    dialect: &str,
) -> Result<DraftJoinChain, String> {
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return Err("SQL input cannot be empty.".to_string());
    }

    let statements = match dialect.trim().to_ascii_lowercase().as_str() {
        "oracle" => Parser::parse_sql(&OracleDialect {}, trimmed),
        "generic" | "" => Parser::parse_sql(&GenericDialect {}, trimmed),
        other => {
            return Err(format!(
                "Unsupported SQL dialect '{}'. Expected 'oracle' or 'generic'.",
                other
            ))
        }
    }
    .map_err(|e| format!("Failed to parse SQL ({} dialect): {}", dialect, e))?;

    if statements.is_empty() {
        return Err("No SQL statement found.".to_string());
    }

    let mut warnings = Vec::new();
    if statements.len() > 1 {
        warnings.push("Multiple SQL statements detected; only the first SELECT is parsed.".to_string());
    }

    let query = match &statements[0] {
        Statement::Query(q) => q,
        _ => return Err("Only SELECT ... JOIN ... ON ... queries are supported.".to_string()),
    };

    if query.with.is_some() {
        warnings.push(
            "WITH (CTE) clauses are not automatically converted; consider modeling them as chained steps."
                .to_string(),
        );
    }

    let select = match query.body.as_ref() {
        SetExpr::Select(s) => s,
        _ => {
            return Err(
                "Unsupported query body (e.g., UNION/VALUES). Provide a SELECT ... JOIN query."
                    .to_string(),
            )
        }
    };

    if select.selection.is_some() {
        warnings.push("WHERE clause detected; filter predicates are not stored in join_rules.json.".to_string());
    }
    if !matches!(&select.group_by, sqlparser::ast::GroupByExpr::Expressions(v, _) if v.is_empty()) {
        warnings.push("GROUP BY clause detected; aggregations are not supported in join_rules.json.".to_string());
    }
    if select.having.is_some() {
        warnings.push("HAVING clause detected and ignored.".to_string());
    }
    if query.order_by.is_some() {
        warnings.push("ORDER BY clause detected and ignored.".to_string());
    }

    let first_from = select
        .from
        .first()
        .ok_or_else(|| "SELECT query must include a FROM clause.".to_string())?;

    if select.from.len() > 1 {
        warnings.push(
            "Comma-separated FROM tables detected; use explicit JOIN ... ON syntax for accurate key extraction."
                .to_string(),
        );
    }

    if first_from.joins.is_empty() {
        let (base_table, base_alias) =
            table_factor_name_and_alias(&first_from.relation, &mut Vec::new());
        let clean_sql = trimmed.trim_end_matches(';').trim().to_string();
        let slug: String = base_table
            .to_lowercase()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        let rule_name = format!("check_{}", slug.trim_matches('_'));
        let step = DraftJoinRule {
            name: rule_name.clone(),
            description: format!("SQL file check on {}", base_table),
            left_alias: base_alias,
            right_alias: String::new(),
            left_file_set: String::new(),
            left_slot: base_table,
            left_from_output: None,
            right_file_set: String::new(),
            right_slot: String::new(),
            keys: Vec::new(),
            join_type: "sql_check".to_string(),
            selected_columns: DraftSelectedColumns {
                left: Vec::new(),
                right: Vec::new(),
                unqualified: Vec::new(),
            },
            save_as: None,
            sql_query: Some(clean_sql),
            pass_condition: Some(PassCondition {
                mode: "zero_rows".to_string(),
                threshold: 0,
            }),
            warnings: Vec::new(),
        };
        return Ok(DraftJoinChain {
            chain_name: rule_name,
            steps: vec![step],
            warnings: Vec::new(),
        });
    }

    let (base_table, base_alias) = table_factor_name_and_alias(&first_from.relation, &mut warnings);
    let total_joins = first_from.joins.len();
    let chain_name = if total_joins == 1 {
        let (rt, _) = table_factor_name_and_alias(&first_from.joins[0].relation, &mut Vec::new());
        format!("join_{}_{}", base_table.to_lowercase(), rt.to_lowercase())
    } else {
        format!("chain_{}_{}tables", base_table.to_lowercase(), total_joins + 1)
    };

    // Collect projected columns grouped by qualifier (lowercase) or unqualified
    let mut cols_by_qualifier: std::collections::HashMap<String, Vec<String>> =
        std::collections::HashMap::new();
    let mut unqualified_cols: Vec<String> = Vec::new();
    let mut has_wildcard = false;

    for item in &select.projection {
        match item {
            SelectItem::UnnamedExpr(expr) | SelectItem::ExprWithAlias { expr, .. } => {
                match expr {
                    SqlExpr::CompoundIdentifier(idents) if idents.len() >= 2 => {
                        let qual = idents[idents.len() - 2].value.to_ascii_lowercase();
                        let col_name = idents[idents.len() - 1].value.clone();
                        cols_by_qualifier.entry(qual).or_default().push(col_name);
                    }
                    SqlExpr::Identifier(ident) => {
                        unqualified_cols.push(ident.value.clone());
                    }
                    other => {
                        warnings.push(format!(
                            "Computed/expression projection '{}' cannot be mapped directly to select_columns.",
                            other
                        ));
                    }
                }
            }
            SelectItem::Wildcard(_) | SelectItem::QualifiedWildcard(_, _) => {
                has_wildcard = true;
                warnings.push(
                    "Wildcard (*) projection detected; leave select_columns empty to include all columns or pick explicit columns."
                        .to_string(),
                );
            }
        }
    }

    let mut accumulated_aliases = vec![base_alias.clone(), base_table.clone()];
    let mut known_qualifiers: std::collections::HashSet<String> = std::collections::HashSet::new();
    known_qualifiers.insert(base_alias.to_ascii_lowercase());
    known_qualifiers.insert(base_table.to_ascii_lowercase());

    let mut steps: Vec<DraftJoinRule> = Vec::with_capacity(total_joins);

    // Pre-extract each join's metadata and keys
    let mut parsed_joins: Vec<(String, String, String, Vec<JoinKeySpec>)> =
        Vec::with_capacity(total_joins);

    for join in &first_from.joins {
        let (right_table, right_alias) = table_factor_name_and_alias(&join.relation, &mut warnings);
        let join_type = map_join_operator(&join.join_operator, &mut warnings);

        let mut keys = Vec::new();
        let constraint = match &join.join_operator {
            JoinOperator::Inner(c)
            | JoinOperator::LeftOuter(c)
            | JoinOperator::RightOuter(c)
            | JoinOperator::FullOuter(c)
            | JoinOperator::LeftSemi(c)
            | JoinOperator::LeftAnti(c) => Some(c),
            _ => None,
        };

        match constraint {
            Some(JoinConstraint::On(on_expr)) => {
                extract_on_keys(
                    on_expr,
                    &accumulated_aliases,
                    &right_alias,
                    &mut keys,
                    &mut warnings,
                );
            }
            Some(JoinConstraint::Using(cols)) => {
                for ident in cols {
                    let col_name = ident.value.clone();
                    if !col_name.is_empty() {
                        keys.push(JoinKeySpec {
                            left: col_name.clone(),
                            right: col_name,
                            trim: true,
                            case_insensitive: false,
                        });
                    }
                }
            }
            _ => {
                warnings.push(format!(
                    "No ON / USING join constraint found for '{}'; add join keys manually.",
                    right_table
                ));
            }
        }

        accumulated_aliases.push(right_alias.clone());
        accumulated_aliases.push(right_table.clone());
        known_qualifiers.insert(right_alias.to_ascii_lowercase());
        known_qualifiers.insert(right_table.to_ascii_lowercase());
        parsed_joins.push((right_table, right_alias, join_type, keys));
    }

    // Warn on any projected qualifier that didn't match any table/alias
    for qual in cols_by_qualifier.keys() {
        if !known_qualifiers.contains(qual) {
            warnings.push(format!(
                "Projected table qualifier '{}' did not match any FROM/JOIN table or alias.",
                qual
            ));
        }
    }

    // Helper to pull unique columns for a table/alias
    let get_cols = |alias: &str, table: &str| -> Vec<String> {
        let mut out = Vec::new();
        for key in [alias.to_ascii_lowercase(), table.to_ascii_lowercase()] {
            if let Some(list) = cols_by_qualifier.get(&key) {
                for c in list {
                    if !out.contains(c) {
                        out.push(c.clone());
                    }
                }
            }
        }
        out
    };

    // Collect left-side columns that future steps will need as join keys so intermediate
    // steps don't drop a key column before a downstream join uses it.
    let mut future_left_keys_after: Vec<Vec<String>> = vec![Vec::new(); total_joins];
    for idx in 0..total_joins {
        let mut needed = Vec::new();
        for later in &parsed_joins[(idx + 1)..] {
            for k in &later.3 {
                if !needed.contains(&k.left) {
                    needed.push(k.left.clone());
                }
            }
        }
        future_left_keys_after[idx] = needed;
    }

    let mut carried_left_cols: Vec<String> = if has_wildcard {
        Vec::new()
    } else {
        get_cols(&base_alias, &base_table)
    };

    for (idx, (right_table, right_alias, join_type, keys)) in parsed_joins.into_iter().enumerate() {
        let is_first = idx == 0;
        let is_last = idx + 1 == total_joins;
        let step_name = if total_joins == 1 {
            chain_name.clone()
        } else {
            format!("{}_step{}", chain_name, idx + 1)
        };
        let prev_out = if is_first {
            None
        } else {
            Some(format!("{}_step{}_out", chain_name, idx))
        };
        let save_as = if total_joins == 1 {
            None
        } else if is_last {
            Some(format!("{}_final", chain_name))
        } else {
            Some(format!("{}_step{}_out", chain_name, idx + 1))
        };

        let right_cols = if has_wildcard {
            Vec::new()
        } else {
            get_cols(&right_alias, &right_table)
        };

        let mut step_left_cols = carried_left_cols.clone();
        if !has_wildcard && (!step_left_cols.is_empty() || !right_cols.is_empty()) {
            // Ensure any key needed by downstream steps stays in the intermediate output
            for needed_key in &future_left_keys_after[idx] {
                if !step_left_cols.contains(needed_key) && !right_cols.contains(needed_key) {
                    step_left_cols.push(needed_key.clone());
                }
            }
        }

        // Update carried columns for next step
        if !has_wildcard {
            let mut next_carried = step_left_cols.clone();
            for rc in &right_cols {
                if !next_carried.contains(rc) {
                    next_carried.push(rc.clone());
                }
            }
            carried_left_cols = next_carried;
        }

        let left_desc = if is_first {
            base_table.clone()
        } else {
            prev_out.clone().unwrap_or_default()
        };

        steps.push(DraftJoinRule {
            name: step_name,
            description: format!(
                "Generated from SQL ({} join {} -> {})",
                join_type, left_desc, right_table
            ),
            left_alias: if is_first {
                base_alias.clone()
            } else {
                format!("s{}", idx)
            },
            right_alias,
            left_file_set: String::new(),
            left_slot: if is_first {
                base_table.clone()
            } else {
                String::new()
            },
            left_from_output: prev_out,
            right_file_set: String::new(),
            right_slot: right_table,
            keys,
            join_type,
            selected_columns: DraftSelectedColumns {
                left: step_left_cols,
                right: right_cols,
                unqualified: if is_last {
                    unqualified_cols.clone()
                } else {
                    Vec::new()
                },
            },
            save_as,
            sql_query: None,
            pass_condition: None,
            warnings: Vec::new(),
        });
    }

    Ok(DraftJoinChain {
        chain_name,
        steps,
        warnings,
    })
}

fn ensure_rule_slots_registered(dir: &std::path::Path, rule: &JoinRule) -> Result<(), String> {
    let file_sets_path = dir.join("file_sets.json");
    if !file_sets_path.exists() {
        return Ok(());
    }
    let raw_fs = fs::read_to_string(&file_sets_path)
        .map_err(|e| format!("Failed reading {}: {}", file_sets_path.display(), e))?;
    let mut fs_cfg: crate::config::FileSetsConfig = serde_json::from_str(&raw_fs)
        .map_err(|e| format!("Invalid JSON in {}: {}", file_sets_path.display(), e))?;
    let mut fs_changed = false;

    for (endpoint, key_cols) in [
        (
            &rule.left,
            rule.keys.iter().map(|k| k.left.clone()).collect::<Vec<_>>(),
        ),
        (
            &rule.right,
            rule.keys.iter().map(|k| k.right.clone()).collect::<Vec<_>>(),
        ),
    ] {
        if endpoint.is_from_output() {
            continue;
        }
        if let (Some(fs_name), Some(slot_name)) = (&endpoint.file_set, &endpoint.slot) {
            let fs_trimmed = fs_name.trim();
            let slot_trimmed = slot_name.trim();
            if !fs_trimmed.is_empty() && !slot_trimmed.is_empty() {
                let fs_entry = fs_cfg
                    .file_sets
                    .entry(fs_trimmed.to_string())
                    .or_insert_with(|| {
                        fs_changed = true;
                        crate::config::FileSetSpec {
                            description: format!("Auto-created file set '{}'", fs_trimmed),
                            slots: std::collections::BTreeMap::new(),
                        }
                    });
                if !fs_entry.slots.contains_key(slot_trimmed) {
                    fs_entry.slots.insert(
                        slot_trimmed.to_string(),
                        crate::config::SlotSpec {
                            required_columns: key_cols,
                        },
                    );
                    fs_changed = true;
                }
            }
        }
    }

    if fs_changed {
        let serialized_fs = serde_json::to_string_pretty(&fs_cfg)
            .map_err(|e| format!("Failed serializing file_sets.json: {}", e))?;
        fs::write(&file_sets_path, format!("{serialized_fs}\n"))
            .map_err(|e| format!("Failed writing {}: {}", file_sets_path.display(), e))?;
    }
    Ok(())
}

/// Appends a reviewed `JoinRule` JSON object to `join_rules.json` or `local_overrides.json`
/// after checking for duplicate rule names.
pub fn save_generated_rule_impl(
    config_dir: Option<&str>,
    rule_json: serde_json::Value,
    target_file: &str,
) -> Result<(), String> {
    upsert_join_rule_impl(config_dir, None, rule_json, target_file)
}

/// Inserts a new `JoinRule` or updates an existing one in place (preserving step order)
/// in `join_rules.json` or `local_overrides.json`.
pub fn upsert_join_rule_impl(
    config_dir: Option<&str>,
    original_name: Option<&str>,
    rule_json: serde_json::Value,
    target_file: &str,
) -> Result<(), String> {
    let normalized_target = target_file.trim();
    if normalized_target != "join_rules.json" && normalized_target != "local_overrides.json" {
        return Err(
            "target_file must be either 'join_rules.json' or 'local_overrides.json'.".to_string(),
        );
    }

    let new_rule: JoinRule = serde_json::from_value(rule_json)
        .map_err(|e| format!("Invalid JoinRule JSON payload: {}", e))?;
    if new_rule.name.trim().is_empty() {
        return Err("Join rule name cannot be empty.".to_string());
    }
    if !new_rule.is_sql_check() && new_rule.keys.is_empty() {
        return Err("Join rule must have at least one join key.".to_string());
    }

    let dir = resolve_config_dir(config_dir)?;
    ensure_rule_slots_registered(&dir, &new_rule)?;

    let target_path = dir.join(normalized_target);
    let orig = original_name.map(str::trim).filter(|s| !s.is_empty());

    if normalized_target == "join_rules.json" {
        let mut file_data: JoinRulesFile = if target_path.exists() {
            let raw = fs::read_to_string(&target_path)
                .map_err(|e| format!("Failed reading {}: {}", target_path.display(), e))?;
            serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid JSON in {}: {}", target_path.display(), e))?
        } else {
            JoinRulesFile {
                version: 2,
                join_rules: Vec::new(),
            }
        };

        if let Some(old_name) = orig {
            if let Some(pos) = file_data.join_rules.iter().position(|r| r.name == old_name) {
                if old_name != new_rule.name
                    && file_data.join_rules.iter().any(|r| r.name == new_rule.name)
                {
                    return Err(format!(
                        "A rule named '{}' already exists in join_rules.json",
                        new_rule.name
                    ));
                }
                file_data.join_rules[pos] = new_rule;
            } else {
                if file_data.join_rules.iter().any(|r| r.name == new_rule.name) {
                    return Err(format!(
                        "A rule named '{}' already exists in join_rules.json",
                        new_rule.name
                    ));
                }
                file_data.join_rules.push(new_rule);
            }
        } else {
            if file_data.join_rules.iter().any(|r| r.name == new_rule.name) {
                return Err(format!(
                    "A rule named '{}' already exists in join_rules.json",
                    new_rule.name
                ));
            }
            file_data.join_rules.push(new_rule);
        }

        let serialized = serde_json::to_string_pretty(&file_data)
            .map_err(|e| format!("Failed serializing join_rules.json: {}", e))?;
        fs::write(&target_path, format!("{serialized}\n"))
            .map_err(|e| format!("Failed writing {}: {}", target_path.display(), e))?;
    } else {
        let mut overrides: LocalOverridesFile = if target_path.exists() {
            let raw = fs::read_to_string(&target_path)
                .map_err(|e| format!("Failed reading {}: {}", target_path.display(), e))?;
            if raw.trim().is_empty() {
                LocalOverridesFile {
                    version: 2,
                    ..Default::default()
                }
            } else {
                serde_json::from_str(&raw)
                    .map_err(|e| format!("Invalid JSON in {}: {}", target_path.display(), e))?
            }
        } else {
            LocalOverridesFile {
                version: 2,
                ..Default::default()
            }
        };

        if let Some(old_name) = orig {
            if let Some(pos) = overrides.join_rules.iter().position(|r| r.name == old_name) {
                if old_name != new_rule.name
                    && overrides.join_rules.iter().any(|r| r.name == new_rule.name)
                {
                    return Err(format!(
                        "A rule named '{}' already exists in local_overrides.json",
                        new_rule.name
                    ));
                }
                overrides.join_rules[pos] = new_rule;
            } else {
                if overrides.join_rules.iter().any(|r| r.name == new_rule.name) {
                    return Err(format!(
                        "A rule named '{}' already exists in local_overrides.json",
                        new_rule.name
                    ));
                }
                overrides.join_rules.push(new_rule);
            }
        } else {
            if overrides.join_rules.iter().any(|r| r.name == new_rule.name) {
                return Err(format!(
                    "A rule named '{}' already exists in local_overrides.json",
                    new_rule.name
                ));
            }
            overrides.join_rules.push(new_rule);
        }

        let serialized = serde_json::to_string_pretty(&overrides)
            .map_err(|e| format!("Failed serializing local_overrides.json: {}", e))?;
        fs::write(&target_path, format!("{serialized}\n"))
            .map_err(|e| format!("Failed writing {}: {}", target_path.display(), e))?;
    }

    Ok(())
}

/// Deletes a join rule by name from `join_rules.json` and/or `local_overrides.json`.
pub fn delete_join_rule_impl(config_dir: Option<&str>, rule_name: &str) -> Result<bool, String> {
    let target = rule_name.trim();
    if target.is_empty() {
        return Err("Rule name cannot be empty.".to_string());
    }

    let dir = resolve_config_dir(config_dir)?;
    let mut removed = false;

    let jr_path = dir.join("join_rules.json");
    if jr_path.exists() {
        let raw = fs::read_to_string(&jr_path)
            .map_err(|e| format!("Failed reading {}: {}", jr_path.display(), e))?;
        let mut file_data: JoinRulesFile = serde_json::from_str(&raw)
            .map_err(|e| format!("Invalid JSON in {}: {}", jr_path.display(), e))?;
        let before = file_data.join_rules.len();
        file_data.join_rules.retain(|r| r.name != target);
        if file_data.join_rules.len() != before {
            removed = true;
            let serialized = serde_json::to_string_pretty(&file_data)
                .map_err(|e| format!("Failed serializing join_rules.json: {}", e))?;
            fs::write(&jr_path, format!("{serialized}\n"))
                .map_err(|e| format!("Failed writing {}: {}", jr_path.display(), e))?;
        }
    }

    let ov_path = dir.join("local_overrides.json");
    if ov_path.exists() {
        let raw = fs::read_to_string(&ov_path)
            .map_err(|e| format!("Failed reading {}: {}", ov_path.display(), e))?;
        if !raw.trim().is_empty() {
            let mut overrides: LocalOverridesFile = serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid JSON in {}: {}", ov_path.display(), e))?;
            let before = overrides.join_rules.len();
            overrides.join_rules.retain(|r| r.name != target);
            if overrides.join_rules.len() != before {
                removed = true;
                let serialized = serde_json::to_string_pretty(&overrides)
                    .map_err(|e| format!("Failed serializing local_overrides.json: {}", e))?;
                fs::write(&ov_path, format!("{serialized}\n"))
                    .map_err(|e| format!("Failed writing {}: {}", ov_path.display(), e))?;
            }
        }
    }

    Ok(removed)
}

/// Atomically saves a multi-step (3+ table) join rule chain into `join_rules.json`
/// or `local_overrides.json`, auto-registering any new slots into `file_sets.json`.
pub fn save_rule_chain_impl(
    config_dir: Option<&str>,
    rules_json: Vec<serde_json::Value>,
    target_file: &str,
) -> Result<usize, String> {
    let normalized_target = target_file.trim();
    if normalized_target != "join_rules.json" && normalized_target != "local_overrides.json" {
        return Err(
            "target_file must be either 'join_rules.json' or 'local_overrides.json'.".to_string(),
        );
    }
    if rules_json.is_empty() {
        return Err("Chain must contain at least one join step.".to_string());
    }

    let mut new_rules = Vec::with_capacity(rules_json.len());
    let mut chain_names = std::collections::HashSet::new();
    for val in rules_json {
        let rule: JoinRule = serde_json::from_value(val)
            .map_err(|e| format!("Invalid JoinRule JSON in chain: {}", e))?;
        if rule.name.trim().is_empty() {
            return Err("Every step in the chain must have a non-empty rule name.".to_string());
        }
        if !rule.is_sql_check() && rule.keys.is_empty() {
            return Err(format!(
                "Step '{}' must define at least one join key.",
                rule.name
            ));
        }
        if !chain_names.insert(rule.name.clone()) {
            return Err(format!(
                "Duplicate step name '{}' inside chain.",
                rule.name
            ));
        }
        new_rules.push(rule);
    }

    let dir = resolve_config_dir(config_dir)?;
    for rule in &new_rules {
        ensure_rule_slots_registered(&dir, rule)?;
    }

    let target_path = dir.join(normalized_target);
    let count = new_rules.len();

    if normalized_target == "join_rules.json" {
        let mut file_data: JoinRulesFile = if target_path.exists() {
            let raw = fs::read_to_string(&target_path)
                .map_err(|e| format!("Failed reading {}: {}", target_path.display(), e))?;
            serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid JSON in {}: {}", target_path.display(), e))?
        } else {
            JoinRulesFile {
                version: 2,
                join_rules: Vec::new(),
            }
        };

        for r in &new_rules {
            if file_data.join_rules.iter().any(|existing| existing.name == r.name) {
                return Err(format!(
                    "A rule named '{}' already exists in join_rules.json",
                    r.name
                ));
            }
        }

        file_data.join_rules.extend(new_rules);
        let serialized = serde_json::to_string_pretty(&file_data)
            .map_err(|e| format!("Failed serializing join_rules.json: {}", e))?;
        fs::write(&target_path, format!("{serialized}\n"))
            .map_err(|e| format!("Failed writing {}: {}", target_path.display(), e))?;
    } else {
        let mut overrides: LocalOverridesFile = if target_path.exists() {
            let raw = fs::read_to_string(&target_path)
                .map_err(|e| format!("Failed reading {}: {}", target_path.display(), e))?;
            if raw.trim().is_empty() {
                LocalOverridesFile {
                    version: 2,
                    ..Default::default()
                }
            } else {
                serde_json::from_str(&raw)
                    .map_err(|e| format!("Invalid JSON in {}: {}", target_path.display(), e))?
            }
        } else {
            LocalOverridesFile {
                version: 2,
                ..Default::default()
            }
        };

        for r in &new_rules {
            if overrides.join_rules.iter().any(|existing| existing.name == r.name) {
                return Err(format!(
                    "A rule named '{}' already exists in local_overrides.json",
                    r.name
                ));
            }
        }

        overrides.join_rules.extend(new_rules);
        let serialized = serde_json::to_string_pretty(&overrides)
            .map_err(|e| format!("Failed serializing local_overrides.json: {}", e))?;
        fs::write(&target_path, format!("{serialized}\n"))
            .map_err(|e| format!("Failed writing {}: {}", target_path.display(), e))?;
    }

    Ok(count)
}

/// Exports all or selected join rules to a user-chosen `.json` path.
/// - When `include_file_sets` is `false`, writes standard `join_rules.json` format.
/// - When `include_file_sets` is `true`, writes a portable bundle (`file_sets` + `join_rules`)
///   directly compatible with `local_overrides.json`.
pub fn export_rules_impl(
    config_dir: Option<&str>,
    destination_path: &str,
    rule_names: &[String],
    include_file_sets: bool,
) -> Result<String, String> {
    let dest_trimmed = destination_path.trim();
    if dest_trimmed.is_empty() {
        return Err("Export destination path cannot be empty.".to_string());
    }

    let workspace = crate::config::load_workspace_config_from_dir(config_dir)?;
    let selected_rules: Vec<JoinRule> = if rule_names.is_empty() {
        workspace.join_rules
    } else {
        let wanted: std::collections::HashSet<&str> =
            rule_names.iter().map(String::as_str).collect();
        workspace
            .join_rules
            .into_iter()
            .filter(|r| wanted.contains(r.name.as_str()))
            .collect()
    };

    if selected_rules.is_empty() {
        return Err("No matching join rules found to export.".to_string());
    }

    let dest = std::path::Path::new(dest_trimmed);
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed creating export directory: {}", e))?;
        }
    }

    let serialized = if include_file_sets {
        let bundle = LocalOverridesFile {
            version: 2,
            file_sets: workspace.file_sets.file_sets,
            join_rules: selected_rules,
        };
        serde_json::to_string_pretty(&bundle)
            .map_err(|e| format!("Failed serializing config bundle: {}", e))?
    } else {
        let file_data = JoinRulesFile {
            version: 2,
            join_rules: selected_rules,
        };
        serde_json::to_string_pretty(&file_data)
            .map_err(|e| format!("Failed serializing join rules: {}", e))?
    };

    fs::write(dest, format!("{serialized}\n"))
        .map_err(|e| format!("Failed writing export file {}: {}", dest.display(), e))?;

    Ok(dest.to_string_lossy().to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportConfigSummary {
    pub file_sets_imported: usize,
    pub file_sets_merged: usize,
    pub rules_imported: usize,
    pub rules_skipped_identical: usize,
    pub rules_renamed_conflict: usize,
    pub renamed_rule_names: Vec<String>,
}

/// Imports File Sets and/or Join Rules from a user-selected JSON file and performs a
/// non-destructive merge into `config/file_sets.json` and `config/join_rules.json`:
/// - Never overwrites existing local rules or existing file set slots.
/// - Exact duplicate rules are skipped cleanly.
/// - Rules with the same name but different definitions are kept alongside the local copy
///   under a unique `<name>_imported` name so no local edits are ever lost.
/// - Existing file sets receive any new slots from the import without overwriting existing slots.
///
/// Supports:
/// - Full bundle (`{ "file_sets": {...}, "join_rules": [...] }`)
/// - Rules file (`{ "join_rules": [...] }`) or raw JSON array of rules
/// - File Sets file (`{ "file_sets": {...} }`)
/// - Single rule object (`{ "name": "...", "left": ..., "right": ... }`)
pub fn import_config_json_impl(
    config_dir: Option<&str>,
    source_path: &str,
) -> Result<ImportConfigSummary, String> {
    let trimmed = source_path.trim();
    if trimmed.is_empty() {
        return Err("Import source path cannot be empty.".to_string());
    }

    let raw = fs::read_to_string(trimmed)
        .map_err(|e| format!("Failed reading import file '{}': {}", trimmed, e))?;
    let parsed: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid JSON in '{}': {}", trimmed, e))?;

    let mut imported_file_sets: std::collections::BTreeMap<String, crate::config::FileSetSpec> =
        std::collections::BTreeMap::new();
    let mut imported_rules: Vec<JoinRule> = Vec::new();

    if let Some(fs_val) = parsed.get("file_sets") {
        if !fs_val.is_null() {
            imported_file_sets = serde_json::from_value(fs_val.clone())
                .map_err(|e| format!("Invalid 'file_sets' section in import file: {}", e))?;
        }
    }

    if let Some(rules_val) = parsed.get("join_rules") {
        if !rules_val.is_null() {
            imported_rules = serde_json::from_value(rules_val.clone())
                .map_err(|e| format!("Invalid 'join_rules' section in import file: {}", e))?;
        }
    } else if imported_file_sets.is_empty() {
        if parsed.is_array() {
            imported_rules = serde_json::from_value(parsed.clone())
                .map_err(|e| format!("Invalid join rule array in import file: {}", e))?;
        } else if parsed.get("name").is_some() {
            let single: JoinRule = serde_json::from_value(parsed.clone())
                .map_err(|e| format!("Invalid join rule object in import file: {}", e))?;
            imported_rules.push(single);
        }
    }

    if imported_file_sets.is_empty() && imported_rules.is_empty() {
        return Err(
            "No file_sets or join_rules found in the selected JSON file.".to_string(),
        );
    }

    let dir = resolve_config_dir(config_dir)?;
    let mut file_sets_imported = 0usize;
    let mut file_sets_merged = 0usize;
    let mut rules_imported = 0usize;
    let mut rules_skipped_identical = 0usize;
    let mut rules_renamed_conflict = 0usize;
    let mut renamed_rule_names: Vec<String> = Vec::new();

    if !imported_file_sets.is_empty() {
        let fs_path = dir.join("file_sets.json");
        let mut fs_config: crate::config::FileSetsConfig = if fs_path.exists() {
            let existing = fs::read_to_string(&fs_path)
                .map_err(|e| format!("Failed reading {}: {}", fs_path.display(), e))?;
            serde_json::from_str(&existing)
                .map_err(|e| format!("Invalid JSON in {}: {}", fs_path.display(), e))?
        } else {
            crate::config::FileSetsConfig {
                version: 2,
                file_sets: std::collections::BTreeMap::new(),
            }
        };

        for (name, spec) in imported_file_sets {
            if let Some(existing_fs) = fs_config.file_sets.get_mut(&name) {
                let mut added_slot = false;
                if existing_fs.description.trim().is_empty() && !spec.description.trim().is_empty() {
                    existing_fs.description = spec.description;
                }
                for (slot_name, slot_spec) in spec.slots {
                    if !existing_fs.slots.contains_key(&slot_name) {
                        existing_fs.slots.insert(slot_name, slot_spec);
                        added_slot = true;
                    }
                }
                if added_slot {
                    file_sets_merged += 1;
                }
            } else {
                fs_config.file_sets.insert(name, spec);
                file_sets_imported += 1;
            }
        }

        let serialized = serde_json::to_string_pretty(&fs_config)
            .map_err(|e| format!("Failed serializing file_sets.json: {}", e))?;
        fs::write(&fs_path, format!("{serialized}\n"))
            .map_err(|e| format!("Failed writing {}: {}", fs_path.display(), e))?;
    }

    if !imported_rules.is_empty() {
        let rules_path = dir.join("join_rules.json");
        let mut rules_file: JoinRulesFile = if rules_path.exists() {
            let existing = fs::read_to_string(&rules_path)
                .map_err(|e| format!("Failed reading {}: {}", rules_path.display(), e))?;
            serde_json::from_str(&existing)
                .map_err(|e| format!("Invalid JSON in {}: {}", rules_path.display(), e))?
        } else {
            JoinRulesFile {
                version: 2,
                join_rules: Vec::new(),
            }
        };

        for mut rule in imported_rules {
            if let Some(existing) = rules_file.join_rules.iter().find(|r| r.name == rule.name) {
                let same = serde_json::to_value(existing).ok() == serde_json::to_value(&rule).ok();
                if same {
                    rules_skipped_identical += 1;
                } else {
                    // Preserve local copy untouched; save incoming conflicting rule under a unique name
                    let base = format!("{}_imported", rule.name);
                    let mut candidate = base.clone();
                    let mut suffix = 2usize;
                    while rules_file.join_rules.iter().any(|r| r.name == candidate) {
                        candidate = format!("{}_{}", base, suffix);
                        suffix += 1;
                    }
                    rule.name = candidate.clone();
                    rules_file.join_rules.push(rule);
                    rules_renamed_conflict += 1;
                    renamed_rule_names.push(candidate);
                }
            } else {
                rules_file.join_rules.push(rule);
                rules_imported += 1;
            }
        }

        let serialized = serde_json::to_string_pretty(&rules_file)
            .map_err(|e| format!("Failed serializing join_rules.json: {}", e))?;
        fs::write(&rules_path, format!("{serialized}\n"))
            .map_err(|e| format!("Failed writing {}: {}", rules_path.display(), e))?;
    }

    Ok(ImportConfigSummary {
        file_sets_imported,
        file_sets_merged,
        rules_imported,
        rules_skipped_identical,
        rules_renamed_conflict,
        renamed_rule_names,
    })
}

