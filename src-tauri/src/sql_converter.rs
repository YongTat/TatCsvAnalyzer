use crate::config::{
    resolve_config_dir, JoinKeySpec, JoinRule, JoinRulesFile, LocalOverridesFile,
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
    pub right_file_set: String,
    pub right_slot: String,
    pub keys: Vec<JoinKeySpec>,
    pub join_type: String,
    pub selected_columns: DraftSelectedColumns,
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
    left_alias: &str,
    right_alias: &str,
    keys: &mut Vec<JoinKeySpec>,
    warnings: &mut Vec<String>,
) {
    match expr {
        SqlExpr::Nested(inner) => {
            extract_on_keys(inner, left_alias, right_alias, keys, warnings);
        }
        SqlExpr::BinaryOp { left, op, right } => match op {
            BinaryOperator::And => {
                extract_on_keys(left, left_alias, right_alias, keys, warnings);
                extract_on_keys(right, left_alias, right_alias, keys, warnings);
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

                    // Orient left/right based on alias qualifiers when present
                    let swapped = l
                        .qualifier
                        .as_deref()
                        .map(|q| q.eq_ignore_ascii_case(right_alias))
                        .unwrap_or(false)
                        && r.qualifier
                            .as_deref()
                            .map(|q| q.eq_ignore_ascii_case(left_alias))
                            .unwrap_or(false);

                    if swapped {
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

/// Parses a `SELECT ... JOIN ... ON ...` SQL statement (Oracle or Generic dialect)
/// into a `DraftJoinRule` with warnings for any unmapped SQL constructs.
pub fn generate_rule_from_sql_impl(sql: &str, dialect: &str) -> Result<DraftJoinRule, String> {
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

    let (left_table, left_alias) = table_factor_name_and_alias(&first_from.relation, &mut warnings);

    let first_join = first_from.joins.first().ok_or_else(|| {
        "SELECT query must contain at least one JOIN ... ON clause.".to_string()
    })?;

    if first_from.joins.len() > 1 {
        warnings.push(format!(
            "{} JOIN clauses found; only the first JOIN was extracted. Split additional joins into chained rules using save_as / from_output.",
            first_from.joins.len()
        ));
    }

    let (right_table, right_alias) = table_factor_name_and_alias(&first_join.relation, &mut warnings);
    let join_type = map_join_operator(&first_join.join_operator, &mut warnings);

    let mut keys = Vec::new();
    let constraint = match &first_join.join_operator {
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
            extract_on_keys(on_expr, &left_alias, &right_alias, &mut keys, &mut warnings);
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
            warnings.push("No ON / USING join constraint found; add join keys manually.".to_string());
        }
    }

    let mut selected_columns = DraftSelectedColumns {
        left: Vec::new(),
        right: Vec::new(),
        unqualified: Vec::new(),
    };

    for item in &select.projection {
        match item {
            SelectItem::UnnamedExpr(expr) | SelectItem::ExprWithAlias { expr, .. } => {
                match expr {
                    SqlExpr::CompoundIdentifier(idents) if idents.len() >= 2 => {
                        let qual = &idents[idents.len() - 2].value;
                        let col_name = idents[idents.len() - 1].value.clone();
                        if qual.eq_ignore_ascii_case(&left_alias)
                            || qual.eq_ignore_ascii_case(&left_table)
                        {
                            selected_columns.left.push(col_name);
                        } else if qual.eq_ignore_ascii_case(&right_alias)
                            || qual.eq_ignore_ascii_case(&right_table)
                        {
                            selected_columns.right.push(col_name);
                        } else {
                            selected_columns.unqualified.push(format!("{qual}.{col_name}"));
                            warnings.push(format!(
                                "Column '{qual}.{col_name}' did not match left alias '{left_alias}' or right alias '{right_alias}'."
                            ));
                        }
                    }
                    SqlExpr::Identifier(ident) => {
                        selected_columns.unqualified.push(ident.value.clone());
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
                warnings.push(
                    "Wildcard (*) projection detected; leave select_columns empty to include all columns or pick explicit columns."
                        .to_string(),
                );
            }
        }
    }

    Ok(DraftJoinRule {
        name: format!("join_{}_{}", left_table.to_lowercase(), right_table.to_lowercase()),
        description: format!("Generated from SQL ({} join {} -> {})", join_type, left_table, right_table),
        left_alias,
        right_alias,
        left_file_set: String::new(),
        left_slot: left_table,
        right_file_set: String::new(),
        right_slot: right_table,
        keys,
        join_type,
        selected_columns,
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
    if new_rule.keys.is_empty() {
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
        if rule.keys.is_empty() {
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
