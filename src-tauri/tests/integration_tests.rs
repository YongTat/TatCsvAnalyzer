use serde_json::json;
use std::collections::HashMap;
use std::fs;
use tat_csv_analyser_lib::config::load_workspace_config_from_dir;
use tat_csv_analyser_lib::engine::{
    execute_join_pipeline_impl, export_result_impl, get_result_page_impl,
};
use tat_csv_analyser_lib::precheck::run_precheck_impl;
use tat_csv_analyser_lib::sql_converter::{generate_rule_from_sql_impl, save_generated_rule_impl};
use tempfile::tempdir;

fn write_starter_config(dir: &std::path::Path) {
    let file_sets = json!({
        "version": 2,
        "file_sets": {
            "Primary": {
                "description": "Primary transactional tables",
                "slots": {
                    "orders": { "required_columns": ["order_id", "batch_id", "item_id", "amount"] },
                    "order_meta": { "required_columns": ["order_id", "region"] }
                }
            },
            "Reference": {
                "description": "Reference lookup tables",
                "slots": {
                    "item_catalog": { "required_columns": ["item_id", "category", "unit_limit"] }
                }
            }
        }
    });

    let join_rules = json!({
        "version": 2,
        "join_rules": [
            {
                "name": "step1_orders_with_meta",
                "description": "Attach metadata to orders",
                "left": { "file_set": "Primary", "slot": "orders", "alias": "ord" },
                "right": { "file_set": "Primary", "slot": "order_meta", "alias": "meta" },
                "keys": [{ "left": "order_id", "right": "order_id", "trim": true, "case_insensitive": false }],
                "join_type": "left",
                "select_columns": {
                    "left": ["order_id", "batch_id", "item_id", "amount"],
                    "right": ["region"]
                },
                "precheck": {
                    "check_missing_columns": true,
                    "flag_unmatched_left_keys": true,
                    "flag_duplicate_right_keys": true,
                    "sample_limit": 25
                },
                "save_as": "orders_enriched"
            },
            {
                "name": "step2_add_item_catalog",
                "description": "Join enriched orders to item catalog",
                "left": { "from_output": "orders_enriched", "alias": "enr" },
                "right": { "file_set": "Reference", "slot": "item_catalog", "alias": "cat" },
                "keys": [{ "left": "item_id", "right": "item_id", "trim": true, "case_insensitive": false }],
                "join_type": "left",
                "select_columns": {
                    "left": ["order_id", "batch_id", "item_id", "amount", "region"],
                    "right": ["category", "unit_limit"]
                },
                "precheck": {
                    "check_missing_columns": true,
                    "flag_unmatched_left_keys": true,
                    "flag_duplicate_right_keys": true,
                    "sample_limit": 25
                },
                "save_as": "orders_full_joined"
            }
        ]
    });

    fs::write(
        dir.join("file_sets.json"),
        serde_json::to_string_pretty(&file_sets).unwrap(),
    )
    .unwrap();
    fs::write(
        dir.join("join_rules.json"),
        serde_json::to_string_pretty(&join_rules).unwrap(),
    )
    .unwrap();
}

#[test]
fn test_pre_read_gating_rejects_empty_file_set_or_files() {
    let tmp = tempdir().unwrap();
    write_starter_config(tmp.path());
    let cfg = tmp.path().to_str();

    let err1 = run_precheck_impl(cfg, "", &HashMap::new()).unwrap_err();
    assert!(err1.contains("Pre-read gate blocked"));

    let err2 = run_precheck_impl(cfg, "Primary", &HashMap::new()).unwrap_err();
    assert!(err2.contains("Pre-read gate blocked"));

    let err3 = execute_join_pipeline_impl(cfg, "", &HashMap::new(), &[], false).unwrap_err();
    assert!(err3.contains("Pre-read gate blocked"));
}

#[test]
fn test_pattern_free_extensibility_and_invalid_chain_order() {
    let tmp = tempdir().unwrap();
    write_starter_config(tmp.path());

    // Add a third file_set without any pattern field via local_overrides.json
    let overrides = json!({
        "version": 2,
        "file_sets": {
            "External": {
                "description": "External feed tables",
                "slots": {
                    "ext_events": { "required_columns": ["event_id", "item_id"] }
                }
            }
        },
        "join_rules": [
            {
                "name": "step3_ext_with_catalog",
                "description": "Join external events to item catalog",
                "left": { "file_set": "External", "slot": "ext_events" },
                "right": { "file_set": "Reference", "slot": "item_catalog" },
                "keys": [{ "left": "item_id", "right": "item_id", "trim": true, "case_insensitive": false }],
                "join_type": "left"
            }
        ]
    });
    fs::write(
        tmp.path().join("local_overrides.json"),
        serde_json::to_string_pretty(&overrides).unwrap(),
    )
    .unwrap();

    let payload = load_workspace_config_from_dir(tmp.path().to_str()).unwrap();
    assert!(payload.overrides_applied);
    assert!(payload.file_sets.file_sets.contains_key("External"));
    assert_eq!(payload.join_rules.len(), 3);

    // Invalid from_output ordering should fail validation
    let bad_rules = json!({
        "version": 2,
        "join_rules": [
            {
                "name": "bad_step",
                "left": { "from_output": "missing_upstream" },
                "right": { "file_set": "Reference", "slot": "item_catalog" },
                "keys": [{ "left": "item_id", "right": "item_id" }],
                "join_type": "left"
            }
        ]
    });
    fs::write(
        tmp.path().join("join_rules.json"),
        serde_json::to_string_pretty(&bad_rules).unwrap(),
    )
    .unwrap();
    let err = load_workspace_config_from_dir(tmp.path().to_str()).unwrap_err();
    assert!(err.contains("missing_upstream"));
}

#[test]
fn test_precheck_detects_missing_columns_unmatched_keys_and_duplicates() {
    let tmp = tempdir().unwrap();
    write_starter_config(tmp.path());

    // 1. Missing column check (`amount` omitted)
    let bad_orders = tmp.path().join("bad_orders.csv");
    fs::write(&bad_orders, "order_id,batch_id,item_id\nO1,B1,I1\n").unwrap();
    let meta = tmp.path().join("order_meta.csv");
    fs::write(&meta, "order_id,region\nO1,APAC\n").unwrap();

    let mut map = HashMap::new();
    map.insert(
        "Primary.orders".to_string(),
        bad_orders.to_string_lossy().to_string(),
    );
    map.insert(
        "Primary.order_meta".to_string(),
        meta.to_string_lossy().to_string(),
    );

    let reports = run_precheck_impl(tmp.path().to_str(), "Primary", &map).unwrap();
    let step1 = reports
        .iter()
        .find(|r| r.rule_name == "step1_orders_with_meta")
        .unwrap();
    assert!(step1.missing_left_columns.contains(&"amount".to_string()));
    assert!(!step1.passed);

    // 2. Unmatched left keys + duplicate right keys check
    let good_orders = tmp.path().join("good_orders.csv");
    fs::write(
        &good_orders,
        "order_id,batch_id,item_id,amount\n O1 ,B1,I1,100\nO2,B2,I2,200\nO_MISSING,B3,I1,300\n",
    )
    .unwrap();
    let dup_meta = tmp.path().join("dup_meta.csv");
    fs::write(
        &dup_meta,
        "order_id,region\nO1,APAC\nO2,EMEA\nO2,EMEA_Dup\n",
    )
    .unwrap();

    map.insert(
        "Primary.orders".to_string(),
        good_orders.to_string_lossy().to_string(),
    );
    map.insert(
        "Primary.order_meta".to_string(),
        dup_meta.to_string_lossy().to_string(),
    );

    let reports2 = run_precheck_impl(tmp.path().to_str(), "Primary", &map).unwrap();
    let step1_b = reports2
        .iter()
        .find(|r| r.rule_name == "step1_orders_with_meta")
        .unwrap();
    assert!(step1_b.missing_left_columns.is_empty());
    assert_eq!(step1_b.unmatched_left_key_count, 1);
    assert_eq!(step1_b.sample_unmatched_keys, vec!["O_MISSING".to_string()]);
    assert_eq!(step1_b.duplicate_right_key_count, 1);
}

#[test]
fn test_chained_multi_file_joins_pagination_and_export() {
    let tmp = tempdir().unwrap();
    write_starter_config(tmp.path());

    let orders = tmp.path().join("orders.csv");
    fs::write(
        &orders,
        "order_id,batch_id,item_id,amount\nO1,B1,I1,100\nO2,B2,I2,150\nO3,B3,I1,200\n",
    )
    .unwrap();
    let meta = tmp.path().join("order_meta.csv");
    fs::write(
        &meta,
        "order_id,region\nO1,APAC\nO2,EMEA\nO3,APAC\n",
    )
    .unwrap();
    let catalog = tmp.path().join("item_catalog.csv");
    fs::write(
        &catalog,
        "item_id,category,unit_limit\nI1,Hardware,50\nI2,Software,80\n",
    )
    .unwrap();

    let mut map = HashMap::new();
    map.insert(
        "Primary.orders".to_string(),
        orders.to_string_lossy().to_string(),
    );
    map.insert(
        "Primary.order_meta".to_string(),
        meta.to_string_lossy().to_string(),
    );
    map.insert(
        "Reference.item_catalog".to_string(),
        catalog.to_string_lossy().to_string(),
    );

    // Execute only step2 explicitly -> engine must auto-resolve step1 dependency!
    let summary = execute_join_pipeline_impl(
        tmp.path().to_str(),
        "Primary",
        &map,
        &["step2_add_item_catalog".to_string()],
        true,
    )
    .unwrap();

    assert_eq!(summary.steps.len(), 2);
    assert_eq!(summary.steps[0].rule_name, "step1_orders_with_meta");
    assert_eq!(summary.steps[1].rule_name, "step2_add_item_catalog");
    assert_eq!(summary.final_row_count, 3);
    assert_eq!(
        summary.final_columns,
        vec![
            "order_id",
            "batch_id",
            "item_id",
            "amount",
            "region",
            "category",
            "unit_limit"
        ]
    );

    // Test paginated slice (offset=1, limit=2)
    let result_id = summary.final_result_id.unwrap();
    let page = get_result_page_impl(&result_id, 1, 2).unwrap();
    assert_eq!(page.total_rows, 3);
    assert_eq!(page.offset, 1);
    assert_eq!(page.rows.len(), 2);
    assert_eq!(page.rows[0][0], "O2");
    assert_eq!(page.rows[0][5], "Software");

    // Test CSV & Parquet export
    let csv_out = tmp.path().join("out.csv");
    export_result_impl(&result_id, csv_out.to_str().unwrap(), "csv").unwrap();
    assert!(csv_out.is_file());
    let pq_out = tmp.path().join("out.parquet");
    export_result_impl(&result_id, pq_out.to_str().unwrap(), "parquet").unwrap();
    assert!(pq_out.is_file());
}

#[test]
fn test_sql_generator_oracle_warnings_and_save() {
    let tmp = tempdir().unwrap();
    write_starter_config(tmp.path());

    let sql = "SELECT o.order_id, o.item_id, c.unit_limit \
               FROM orders o \
               LEFT JOIN item_catalog c ON TRIM(LOWER(o.item_id)) = TRIM(LOWER(c.item_id))";
    let draft = generate_rule_from_sql_impl(sql, "oracle").unwrap();
    assert_eq!(draft.join_type, "left");
    assert_eq!(draft.left_alias, "o");
    assert_eq!(draft.right_alias, "c");
    assert_eq!(draft.keys.len(), 1);
    assert!(draft.keys[0].trim);
    assert!(draft.keys[0].case_insensitive);
    assert_eq!(draft.selected_columns.left, vec!["order_id", "item_id"]);
    assert_eq!(draft.selected_columns.right, vec!["unit_limit"]);
    assert!(draft.warnings.is_empty());

    // Unsupported OR + subquery should surface warnings
    let warn_sql = "SELECT a.id FROM (SELECT id FROM t1) a INNER JOIN t2 b ON a.id = b.id OR a.code = b.code WHERE a.id > 0";
    let warn_draft = generate_rule_from_sql_impl(warn_sql, "generic").unwrap();
    assert!(warn_draft.warnings.iter().any(|w| w.contains("OR condition")));
    assert!(warn_draft.warnings.iter().any(|w| w.contains("Subquery")));
    assert!(warn_draft.warnings.iter().any(|w| w.contains("WHERE")));

    // Save generated rule and check duplicate guard
    let new_rule = json!({
        "name": "generated_rule_1",
        "description": "Saved from SQL test",
        "left": { "file_set": "Primary", "slot": "orders", "alias": "o" },
        "right": { "file_set": "Reference", "slot": "item_catalog", "alias": "c" },
        "keys": [{ "left": "item_id", "right": "item_id", "trim": true, "case_insensitive": true }],
        "join_type": "left",
        "select_columns": { "left": ["order_id", "item_id"], "right": ["unit_limit"] },
        "precheck": {
            "check_missing_columns": true,
            "flag_unmatched_left_keys": true,
            "flag_duplicate_right_keys": true,
            "sample_limit": 25
        }
    });

    save_generated_rule_impl(tmp.path().to_str(), new_rule.clone(), "join_rules.json").unwrap();
    let dup_err =
        save_generated_rule_impl(tmp.path().to_str(), new_rule, "join_rules.json").unwrap_err();
    assert!(dup_err.contains("already exists"));
}

#[test]
fn test_list_folder_csvs_and_sql_csv_suffix_auto_slot() {
    let tmp = tempdir().unwrap();
    write_starter_config(tmp.path());

    fs::write(tmp.path().join("equipment_info.csv"), "equipment,area\nEQ1,A\n").unwrap();
    fs::write(tmp.path().join("equipment_availability.csv"), "equipment,avail\nEQ1,99\n").unwrap();
    fs::write(tmp.path().join("notes.txt"), "ignore me").unwrap();

    let csvs = tat_csv_analyser_lib::config::list_folder_csvs_impl(tmp.path().to_str().unwrap()).unwrap();
    assert_eq!(csvs.len(), 2);
    assert_eq!(csvs[0].name, "equipment_availability.csv");
    assert_eq!(csvs[0].stem, "equipment_availability");
    assert_eq!(csvs[1].name, "equipment_info.csv");
    assert_eq!(csvs[1].stem, "equipment_info");

    // SQL with .csv extension should extract stems cleanly
    let sql = "SELECT * FROM equipment_info.csv t1 LEFT JOIN equipment_availability.csv t2 ON t1.equipment = t2.equipment";
    let draft = generate_rule_from_sql_impl(sql, "oracle").unwrap();
    assert_eq!(draft.left_slot, "equipment_info");
    assert_eq!(draft.right_slot, "equipment_availability");

    // Saving a rule with brand-new slots should auto-register them in file_sets.json
    let rule = json!({
        "name": "check_equipment_avail",
        "description": "Check all equipment has availability",
        "left": { "file_set": "Primary", "slot": "equipment_info", "alias": "t1" },
        "right": { "file_set": "Primary", "slot": "equipment_availability", "alias": "t2" },
        "keys": [{ "left": "equipment", "right": "equipment", "trim": true, "case_insensitive": false }],
        "join_type": "left"
    });
    save_generated_rule_impl(tmp.path().to_str(), rule, "join_rules.json").unwrap();

    let reloaded = load_workspace_config_from_dir(tmp.path().to_str()).unwrap();
    let primary = reloaded.file_sets.file_sets.get("Primary").unwrap();
    assert!(primary.slots.contains_key("equipment_info"));
    assert!(primary.slots.contains_key("equipment_availability"));

    // Update rule in place via upsert_join_rule_impl (change join_type to anti)
    let updated_rule = json!({
        "name": "check_equipment_avail",
        "description": "Find equipment missing availability",
        "left": { "file_set": "Primary", "slot": "equipment_info", "alias": "t1" },
        "right": { "file_set": "Primary", "slot": "equipment_availability", "alias": "t2" },
        "keys": [{ "left": "equipment", "right": "equipment", "trim": true, "case_insensitive": false }],
        "join_type": "anti"
    });
    tat_csv_analyser_lib::sql_converter::upsert_join_rule_impl(
        tmp.path().to_str(),
        Some("check_equipment_avail"),
        updated_rule,
        "join_rules.json",
    )
    .unwrap();
    let reloaded2 = load_workspace_config_from_dir(tmp.path().to_str()).unwrap();
    let edited = reloaded2
        .join_rules
        .iter()
        .find(|r| r.name == "check_equipment_avail")
        .unwrap();
    assert_eq!(edited.join_type, "anti");

    // Delete rule via delete_join_rule_impl
    let removed = tat_csv_analyser_lib::sql_converter::delete_join_rule_impl(
        tmp.path().to_str(),
        "check_equipment_avail",
    )
    .unwrap();
    assert!(removed);
    let reloaded3 = load_workspace_config_from_dir(tmp.path().to_str()).unwrap();
    assert!(reloaded3
        .join_rules
        .iter()
        .all(|r| r.name != "check_equipment_avail"));
}

#[test]
fn test_upsert_file_set_and_stale_rule_warning() {
    let tmp = tempdir().unwrap();
    write_starter_config(tmp.path());

    let mut slots = std::collections::BTreeMap::new();
    slots.insert(
        "equipment_info".to_string(),
        tat_csv_analyser_lib::config::SlotSpec {
            required_columns: vec!["eqpt_id".to_string()],
        },
    );
    slots.insert(
        "equipment_availability".to_string(),
        tat_csv_analyser_lib::config::SlotSpec {
            required_columns: vec![],
        },
    );

    tat_csv_analyser_lib::config::upsert_file_set_impl(
        tmp.path().to_str(),
        "CustomSet",
        "Created from folder CSVs",
        slots,
    )
    .unwrap();

    // Even if a stale rule references a missing file_set, file_sets.json should still load with a warning
    let stale_rules = json!({
        "version": 2,
        "join_rules": [
            {
                "name": "stale_rule",
                "left": { "file_set": "OldDeletedSet", "slot": "old_slot" },
                "right": { "file_set": "CustomSet", "slot": "equipment_info" },
                "keys": [{ "left": "id", "right": "eqpt_id" }],
                "join_type": "left"
            }
        ]
    });
    fs::write(
        tmp.path().join("join_rules.json"),
        serde_json::to_string_pretty(&stale_rules).unwrap(),
    )
    .unwrap();

    let payload = load_workspace_config_from_dir(tmp.path().to_str()).unwrap();
    assert!(payload.file_sets.file_sets.contains_key("CustomSet"));
    assert!(payload
        .warnings
        .iter()
        .any(|w| w.contains("OldDeletedSet")));
}

#[test]
fn test_files_fingerprint_detects_edits_and_deletions() {
    let tmp = tempdir().unwrap();
    let f = tmp.path().join("sample.csv");
    fs::write(&f, "id,val\n1,a\n").unwrap();
    let p = f.to_string_lossy().to_string();

    let fp1 = tat_csv_analyser_lib::config::get_files_fingerprint_impl(&[p.clone()]).unwrap();
    let before = fp1.get(&p).unwrap().clone();
    assert_ne!(before, "missing");

    // Append a row -> size changes immediately -> fingerprint must change
    fs::write(&f, "id,val\n1,a\n2,b\n").unwrap();
    let fp2 = tat_csv_analyser_lib::config::get_files_fingerprint_impl(&[p.clone()]).unwrap();
    assert_ne!(fp2.get(&p).unwrap(), &before);

    // Delete file -> fingerprint reports "missing"
    fs::remove_file(&f).unwrap();
    let fp3 = tat_csv_analyser_lib::config::get_files_fingerprint_impl(&[p.clone()]).unwrap();
    assert_eq!(fp3.get(&p).unwrap(), "missing");
}

#[test]
fn test_save_rule_chain_3_tables_end_to_end() {
    let tmp = tempdir().unwrap();
    write_starter_config(tmp.path());

    let chain = vec![
        json!({
            "name": "eq_chain_step1",
            "description": "Join equipment to availability",
            "left": { "file_set": "Primary", "slot": "eq_info", "alias": "t1" },
            "right": { "file_set": "Primary", "slot": "eq_avail", "alias": "t2" },
            "keys": [{ "left": "eq_id", "right": "eq_id", "trim": true, "case_insensitive": false }],
            "join_type": "left",
            "save_as": "eq_chain_step1_out"
        }),
        json!({
            "name": "eq_chain_step2",
            "description": "Attach efficiency to equipment+availability",
            "left": { "from_output": "eq_chain_step1_out", "alias": "s1" },
            "right": { "file_set": "Primary", "slot": "eq_eff", "alias": "t3" },
            "keys": [{ "left": "eq_id", "right": "eq_id", "trim": true, "case_insensitive": false }],
            "join_type": "left",
            "save_as": "eq_chain_final"
        }),
    ];

    let saved = tat_csv_analyser_lib::sql_converter::save_rule_chain_impl(
        tmp.path().to_str(),
        chain,
        "join_rules.json",
    )
    .unwrap();
    assert_eq!(saved, 2);

    // Execute the 3-table chain end-to-end
    let t1 = tmp.path().join("eq_info.csv");
    let t2 = tmp.path().join("eq_avail.csv");
    let t3 = tmp.path().join("eq_eff.csv");
    fs::write(&t1, "eq_id,group\nE1,G1\nE2,G2\n").unwrap();
    fs::write(&t2, "eq_id,avail\nE1,95\nE2,98\n").unwrap();
    fs::write(&t3, "eq_id,eff\nE1,0.88\nE2,0.92\n").unwrap();

    let mut map = HashMap::new();
    map.insert("Primary.eq_info".to_string(), t1.to_string_lossy().to_string());
    map.insert("Primary.eq_avail".to_string(), t2.to_string_lossy().to_string());
    map.insert("Primary.eq_eff".to_string(), t3.to_string_lossy().to_string());

    let summary = execute_join_pipeline_impl(
        tmp.path().to_str(),
        "Primary",
        &map,
        &["eq_chain_step2".to_string()],
        false,
    )
    .unwrap();
    assert_eq!(summary.steps.len(), 2);
    assert_eq!(summary.final_row_count, 2);
    assert!(summary.final_columns.contains(&"avail".to_string()));
    assert!(summary.final_columns.contains(&"eff".to_string()));
}

#[test]
fn test_export_rules_and_bundle() {
    let tmp = tempdir().unwrap();
    write_starter_config(tmp.path());

    // 1. Export all rules as standard join_rules.json
    let all_out = tmp.path().join("exported_all.json");
    tat_csv_analyser_lib::sql_converter::export_rules_impl(
        tmp.path().to_str(),
        all_out.to_str().unwrap(),
        &[],
        false,
    )
    .unwrap();
    let parsed_all: tat_csv_analyser_lib::config::JoinRulesFile =
        serde_json::from_str(&fs::read_to_string(&all_out).unwrap()).unwrap();
    assert_eq!(parsed_all.join_rules.len(), 2);

    // 2. Export a single filtered rule
    let one_out = tmp.path().join("exported_one.json");
    tat_csv_analyser_lib::sql_converter::export_rules_impl(
        tmp.path().to_str(),
        one_out.to_str().unwrap(),
        &["step1_orders_with_meta".to_string()],
        false,
    )
    .unwrap();
    let parsed_one: tat_csv_analyser_lib::config::JoinRulesFile =
        serde_json::from_str(&fs::read_to_string(&one_out).unwrap()).unwrap();
    assert_eq!(parsed_one.join_rules.len(), 1);
    assert_eq!(parsed_one.join_rules[0].name, "step1_orders_with_meta");

    // 3. Export full portable bundle (file_sets + join_rules)
    let bundle_out = tmp.path().join("exported_bundle.json");
    tat_csv_analyser_lib::sql_converter::export_rules_impl(
        tmp.path().to_str(),
        bundle_out.to_str().unwrap(),
        &[],
        true,
    )
    .unwrap();
    let parsed_bundle: tat_csv_analyser_lib::config::LocalOverridesFile =
        serde_json::from_str(&fs::read_to_string(&bundle_out).unwrap()).unwrap();
    assert!(parsed_bundle.file_sets.contains_key("Primary"));
    assert!(parsed_bundle.file_sets.contains_key("Reference"));
    assert_eq!(parsed_bundle.join_rules.len(), 2);
}

#[test]
fn test_working_folder_auto_resolves_all_csvs() {
    let tmp = tempdir().unwrap();
    write_starter_config(tmp.path());

    // Place CSVs in a separate working folder with zero explicit slot_file_map entries
    let data_dir = tmp.path().join("workspace_csvs");
    fs::create_dir_all(&data_dir).unwrap();
    fs::write(
        data_dir.join("orders.csv"),
        "order_id,batch_id,item_id,amount\nO1,B1,I1,100\nO2,B2,I2,200\n",
    )
    .unwrap();
    fs::write(data_dir.join("order_meta.csv"), "order_id,region\nO1,APAC\nO2,EMEA\n").unwrap();
    fs::write(
        data_dir.join("item_catalog.csv"),
        "item_id,category,unit_limit\nI1,HW,50\nI2,SW,80\n",
    )
    .unwrap();

    let empty_map = HashMap::new();
    let reports = tat_csv_analyser_lib::precheck::run_precheck_with_folder_impl(
        tmp.path().to_str(),
        "Primary",
        data_dir.to_str(),
        &empty_map,
    )
    .unwrap();
    let step1 = reports
        .iter()
        .find(|r| r.rule_name == "step1_orders_with_meta")
        .unwrap();
    assert!(step1.passed);

    let summary = tat_csv_analyser_lib::engine::execute_join_pipeline_with_folder_impl(
        tmp.path().to_str(),
        "Primary",
        data_dir.to_str(),
        &empty_map,
        &["step2_add_item_catalog".to_string()],
        false,
    )
    .unwrap();
    assert_eq!(summary.steps.len(), 2);
    assert_eq!(summary.final_row_count, 2);
}

#[test]
fn test_sql_generator_3_table_chain() {
    let sql = "SELECT t1.eq_id, t1.area, t2.avail, t3.eff \
               FROM equipment_info.csv t1 \
               LEFT JOIN equipment_availability.csv t2 ON t1.eq_id = t2.eq_id \
               INNER JOIN equipment_efficiency.csv t3 ON t3.eq_id = t1.eq_id";
    let chain =
        tat_csv_analyser_lib::sql_converter::generate_rule_chain_from_sql_impl(sql, "oracle")
            .unwrap();

    assert_eq!(chain.steps.len(), 2);
    assert!(chain.warnings.is_empty());

    let s1 = &chain.steps[0];
    assert_eq!(s1.left_slot, "equipment_info");
    assert_eq!(s1.right_slot, "equipment_availability");
    assert_eq!(s1.join_type, "left");
    assert!(s1.left_from_output.is_none());
    assert!(s1.save_as.is_some());

    let s2 = &chain.steps[1];
    assert_eq!(s2.left_from_output, s1.save_as);
    assert_eq!(s2.right_slot, "equipment_efficiency");
    assert_eq!(s2.join_type, "inner");
    assert_eq!(s2.keys.len(), 1);
    assert_eq!(s2.keys[0].left, "eq_id");
    assert_eq!(s2.keys[0].right, "eq_id");
    assert!(s2.selected_columns.left.contains(&"eq_id".to_string()));
    assert!(s2.selected_columns.left.contains(&"avail".to_string()));
    assert_eq!(s2.selected_columns.right, vec!["eff".to_string()]);
}

#[test]
fn test_result_chart_aggregations() {
    let tmp = tempdir().unwrap();
    write_starter_config(tmp.path());

    let data_dir = tmp.path().join("chart_csvs");
    fs::create_dir_all(&data_dir).unwrap();
    fs::write(
        data_dir.join("orders.csv"),
        "order_id,batch_id,item_id,amount\nO1,B1,I1,100\nO2,B2,I2,150\nO3,B3,I1,250\nO4,B4,I2,50\n",
    )
    .unwrap();
    fs::write(
        data_dir.join("order_meta.csv"),
        "order_id,region\nO1,APAC\nO2,EMEA\nO3,APAC\nO4,AMER\n",
    )
    .unwrap();
    fs::write(
        data_dir.join("item_catalog.csv"),
        "item_id,category,unit_limit\nI1,HW,50\nI2,SW,80\n",
    )
    .unwrap();

    let summary = tat_csv_analyser_lib::engine::execute_join_pipeline_with_folder_impl(
        tmp.path().to_str(),
        "Primary",
        data_dir.to_str(),
        &HashMap::new(),
        &["step2_add_item_catalog".to_string()],
        false,
    )
    .unwrap();
    let result_id = summary.final_result_id.unwrap();

    // 1. Bar chart: SUM(amount) by region (APAC=350, EMEA=150, AMER=50)
    let bar = tat_csv_analyser_lib::engine::get_result_chart_data_impl(
        &result_id,
        "bar",
        "region",
        Some("amount"),
        "sum",
        10,
    )
    .unwrap();
    assert_eq!(bar.total_groups, 3);
    assert_eq!(bar.points[0].label, "APAC");
    assert!((bar.points[0].value - 350.0).abs() < 1e-6);

    // 2. Histogram on numeric `amount` column (4 bins)
    let hist = tat_csv_analyser_lib::engine::get_result_chart_data_impl(
        &result_id,
        "histogram",
        "amount",
        None,
        "count",
        4,
    )
    .unwrap();
    assert_eq!(hist.points.len(), 4);
    let total_binned: f64 = hist.points.iter().map(|p| p.value).sum();
    assert!((total_binned - 4.0).abs() < 1e-6);
}

#[test]
fn test_case_insensitive_headers_and_available_columns_error() {
    let tmp = tempdir().unwrap();
    write_starter_config(tmp.path());

    // Uppercase CSV headers (`ORDER_ID`, `REGION`) matched by lowercase rule keys (`order_id`, `region`)
    let data_dir = tmp.path().join("upper_csvs");
    fs::create_dir_all(&data_dir).unwrap();
    fs::write(
        data_dir.join("orders.csv"),
        "ORDER_ID,BATCH_ID,ITEM_ID,AMOUNT\nO1,B1,I1,100\n",
    )
    .unwrap();
    fs::write(data_dir.join("order_meta.csv"), "ORDER_ID,REGION\nO1,APAC\n").unwrap();

    let summary = tat_csv_analyser_lib::engine::execute_join_pipeline_with_folder_impl(
        tmp.path().to_str(),
        "Primary",
        data_dir.to_str(),
        &HashMap::new(),
        &["step1_orders_with_meta".to_string()],
        false,
    )
    .unwrap();
    assert_eq!(summary.final_row_count, 1);

    // Truly missing column should return clear "Available columns: [...]" error
    fs::write(data_dir.join("orders.csv"), "WRONG_COL,BATCH_ID\nO1,B1\n").unwrap();
    let err = tat_csv_analyser_lib::engine::execute_join_pipeline_with_folder_impl(
        tmp.path().to_str(),
        "Primary",
        data_dir.to_str(),
        &HashMap::new(),
        &["step1_orders_with_meta".to_string()],
        false,
    )
    .unwrap_err();
    assert!(err.contains("Available columns: [WRONG_COL, BATCH_ID]"));
}

#[test]
fn test_result_pivot_2d_and_filter() {
    let tmp = tempdir().unwrap();
    write_starter_config(tmp.path());

    let data_dir = tmp.path().join("pivot_csvs");
    fs::create_dir_all(&data_dir).unwrap();
    fs::write(
        data_dir.join("orders.csv"),
        "order_id,batch_id,item_id,amount\nO1,B1,I1,100\nO2,B2,I2,150\nO3,B3,I1,250\nO4,B4,I2,50\n",
    )
    .unwrap();
    fs::write(
        data_dir.join("order_meta.csv"),
        "order_id,region\nO1,APAC\nO2,EMEA\nO3,APAC\nO4,APAC\n",
    )
    .unwrap();
    fs::write(
        data_dir.join("item_catalog.csv"),
        "item_id,category,unit_limit\nI1,HW,50\nI2,SW,80\n",
    )
    .unwrap();

    let summary = tat_csv_analyser_lib::engine::execute_join_pipeline_with_folder_impl(
        tmp.path().to_str(),
        "Primary",
        data_dir.to_str(),
        &HashMap::new(),
        &["step2_add_item_catalog".to_string()],
        false,
    )
    .unwrap();
    let result_id = summary.final_result_id.unwrap();

    // 2D Pivot: Rows = region, Series = category, Values = SUM(amount)
    // APAC: HW=350, SW=50 (total=400); EMEA: SW=150 (total=150); Grand=550
    let pivot = tat_csv_analyser_lib::engine::get_result_pivot_data_impl(
        &result_id,
        "region",
        Some("category"),
        Some("amount"),
        "sum",
        None,
        None,
        "total_desc",
        10,
        10,
    )
    .unwrap();
    assert_eq!(pivot.row_labels, vec!["APAC", "EMEA"]);
    assert_eq!(pivot.series_labels.len(), 2);
    assert!((pivot.row_totals[0] - 400.0).abs() < 1e-6);
    assert!((pivot.row_totals[1] - 150.0).abs() < 1e-6);
    assert!((pivot.grand_total - 550.0).abs() < 1e-6);

    // Quick Filter: region contains "emea" -> only EMEA row (150)
    let filtered = tat_csv_analyser_lib::engine::get_result_pivot_data_impl(
        &result_id,
        "region",
        Some("category"),
        Some("amount"),
        "sum",
        Some("region"),
        Some("emea"),
        "total_desc",
        10,
        10,
    )
    .unwrap();
    assert_eq!(filtered.row_labels, vec!["EMEA"]);
    assert!((filtered.grand_total - 150.0).abs() < 1e-6);
}

#[test]
fn test_single_csv_explorer_profile_duplicates_filter_and_pivot() {
    let tmp = tempdir().unwrap();
    let csv_path = tmp.path().join("inventory.csv");
    fs::write(
        &csv_path,
        "item_id,region,qty,note\nI1,APAC,10,ok\nI2,APAC,20,\nI1,apac,15,dup\nI3,EMEA,5,   \n",
    )
    .unwrap();

    let profile =
        tat_csv_analyser_lib::engine::inspect_single_csv_impl(csv_path.to_str().unwrap()).unwrap();
    assert_eq!(profile.row_count, 4);
    assert_eq!(profile.column_count, 4);
    assert_eq!(profile.file_name, "inventory.csv");

    let note_prof = profile
        .profiles
        .iter()
        .find(|p| p.name == "note")
        .unwrap();
    assert_eq!(note_prof.null_count, 1);
    assert_eq!(note_prof.blank_count, 1);

    // Composite key duplicate check (case-insensitive + trimmed): (item_id, region) -> ("i1", "apac") appears twice
    let dups = tat_csv_analyser_lib::engine::check_csv_duplicates_impl(
        &profile.result_id,
        &["item_id".to_string(), "region".to_string()],
        true,
        10,
    )
    .unwrap();
    assert_eq!(dups.total_rows, 4);
    assert_eq!(dups.distinct_keys, 3);
    assert_eq!(dups.duplicate_key_groups, 1);
    assert_eq!(dups.extra_duplicate_rows, 1);
    assert_eq!(dups.top_duplicates[0].count, 2);

    // Filtered page: nulls_only on "note" -> 2 rows (empty + whitespace)
    let null_page = tat_csv_analyser_lib::engine::get_filtered_result_page_impl(
        &profile.result_id,
        Some("note"),
        None,
        true,
        0,
        50,
    )
    .unwrap();
    assert_eq!(null_page.total_rows, 2);

    // Filtered page: substring on "region" = "emea" -> 1 row
    let emea_page = tat_csv_analyser_lib::engine::get_filtered_result_page_impl(
        &profile.result_id,
        Some("region"),
        Some("emea"),
        false,
        0,
        50,
    )
    .unwrap();
    assert_eq!(emea_page.total_rows, 1);

    // Pivot directly on single-CSV result_id
    let pivot = tat_csv_analyser_lib::engine::get_result_pivot_data_impl(
        &profile.result_id,
        "item_id",
        None,
        Some("qty"),
        "sum",
        None,
        None,
        "total_desc",
        10,
        10,
    )
    .unwrap();
    assert_eq!(pivot.row_labels[0], "I1");
    assert!((pivot.row_totals[0] - 25.0).abs() < 1e-6);
    assert!((pivot.grand_total - 50.0).abs() < 1e-6);
}

#[test]
fn test_multi_column_pivot_rows_series_metrics_and_filters() {
    let tmp = tempdir().unwrap();
    let csv_path = tmp.path().join("ops.csv");
    fs::write(
        &csv_path,
        "region,category,shift,status,qty,cost\n\
         APAC,HW,Day,PASS,10,100\n\
         APAC,HW,Day,PASS,20,200\n\
         APAC,HW,Night,FAIL,5,50\n\
         APAC,SW,Day,PASS,15,150\n\
         EMEA,HW,Day,PASS,30,300\n",
    )
    .unwrap();

    let profile =
        tat_csv_analyser_lib::engine::inspect_single_csv_impl(csv_path.to_str().unwrap()).unwrap();

    // Multi-row (region + category) × Multi-series (shift + status) × Multi-metric (Count + SUM(qty))
    // + Multi-filter (region=APAC, status=PASS)
    let req = tat_csv_analyser_lib::engine::PivotQueryRequest {
        result_id: profile.result_id.clone(),
        row_columns: vec!["region".to_string(), "category".to_string()],
        series_columns: vec!["shift".to_string(), "status".to_string()],
        metrics: vec![
            tat_csv_analyser_lib::engine::PivotMetricSpec {
                aggregation: "count".to_string(),
                value_column: None,
            },
            tat_csv_analyser_lib::engine::PivotMetricSpec {
                aggregation: "sum".to_string(),
                value_column: Some("qty".to_string()),
            },
        ],
        filters: vec![
            tat_csv_analyser_lib::engine::PivotFilterSpec {
                column: "region".to_string(),
                value: "apac".to_string(),
                exact: true,
            },
            tat_csv_analyser_lib::engine::PivotFilterSpec {
                column: "status".to_string(),
                value: "pass".to_string(),
                exact: false,
            },
        ],
        sort_by: "total_desc".to_string(),
        max_rows: 20,
        max_series: 10,
    };

    let res = tat_csv_analyser_lib::engine::get_result_multi_pivot_data_impl(&req).unwrap();
    assert_eq!(res.rows_after_filter, 3); // 2 APAC/HW/Day/PASS + 1 APAC/SW/Day/PASS
    assert_eq!(res.row_columns, vec!["region", "category"]);
    assert_eq!(res.series_columns, vec!["shift", "status"]);
    assert_eq!(res.metric_labels, vec!["Count", "SUM(qty)"]);
    assert_eq!(res.row_tuples.len(), 2);
    assert_eq!(res.row_tuples[0], vec!["APAC", "HW"]);
    assert_eq!(res.row_tuples[1], vec!["APAC", "SW"]);
    assert_eq!(
        res.series_labels,
        vec!["Day | PASS · Count", "Day | PASS · SUM(qty)"]
    );
    // Row 0 (APAC | HW): Count=2, SUM(qty)=30
    assert!((res.matrix[0][0] - 2.0).abs() < 1e-6);
    assert!((res.matrix[0][1] - 30.0).abs() < 1e-6);
    // Row 1 (APAC | SW): Count=1, SUM(qty)=15
    assert!((res.matrix[1][0] - 1.0).abs() < 1e-6);
    assert!((res.matrix[1][1] - 15.0).abs() < 1e-6);
}

#[test]
fn test_explorer_sql_single_and_cross_csv_join() {
    let tmp = tempdir().unwrap();
    let eqpt_path = tmp.path().join("equipment.csv");
    let avail_path = tmp.path().join("availability.csv");
    fs::write(
        &eqpt_path,
        "eqpt_id,group_name,capacity\nE1,ETCH,100\nE2,ETCH,200\nE3,LITHO,150\n",
    )
    .unwrap();
    fs::write(&avail_path, "eqpt_id,uptime\nE1,99.5\nE3,95.0\n").unwrap();

    let profile =
        tat_csv_analyser_lib::engine::inspect_single_csv_impl(eqpt_path.to_str().unwrap()).unwrap();

    // 1. Single-CSV SQL aggregation using `data`
    let agg = tat_csv_analyser_lib::engine::run_explorer_sql_impl(
        &profile.result_id,
        "equipment",
        tmp.path().to_str(),
        "SELECT group_name, SUM(capacity) AS total_cap FROM data GROUP BY group_name ORDER BY total_cap DESC",
    )
    .unwrap();
    assert_eq!(agg.row_count, 2);
    assert_eq!(agg.columns, vec!["group_name", "total_cap"]);

    // 2. Ad-hoc cross-CSV SQL LEFT JOIN referencing `availability` in the same folder
    let joined = tat_csv_analyser_lib::engine::run_explorer_sql_impl(
        &profile.result_id,
        "equipment",
        tmp.path().to_str(),
        "SELECT e.eqpt_id, a.uptime FROM equipment e LEFT JOIN availability a ON e.eqpt_id = a.eqpt_id WHERE a.uptime IS NULL",
    )
    .unwrap();
    assert_eq!(joined.row_count, 1);
    assert!(joined
        .registered_tables
        .iter()
        .any(|t| t == "availability"));
    let page = tat_csv_analyser_lib::engine::get_result_page_impl(&joined.result_id, 0, 10).unwrap();
    assert_eq!(page.rows[0][0], "E2");
}

#[test]
fn test_cleanup_old_cache_files_in_dir() {
    let tmp = tempdir().unwrap();
    let results_dir = tmp.path().join("results");
    fs::create_dir_all(&results_dir).unwrap();

    let cache_pq = tmp.path().join("slot_cache.parquet");
    let res_pq = results_dir.join("explore_1.parquet");
    let keep_txt = results_dir.join("notes.txt");
    fs::write(&cache_pq, b"dummy").unwrap();
    fs::write(&res_pq, b"dummy").unwrap();
    fs::write(&keep_txt, b"keep").unwrap();

    // Fresh files should NOT be removed under 24h TTL
    let removed_24h =
        tat_csv_analyser_lib::engine::cleanup_old_cache_files_in_dir(tmp.path(), 24 * 60 * 60);
    assert_eq!(removed_24h, 0);
    assert!(cache_pq.is_file());
    assert!(res_pq.is_file());

    // With 0s TTL, only .parquet files are removed; non-parquet files stay untouched
    let removed_now = tat_csv_analyser_lib::engine::cleanup_old_cache_files_in_dir(tmp.path(), 0);
    assert_eq!(removed_now, 2);
    assert!(!cache_pq.exists());
    assert!(!res_pq.exists());
    assert!(keep_txt.is_file());
}

#[test]
fn test_explorer_sql_case_insensitive_columns_and_tables() {
    let tmp = tempdir().unwrap();
    let eqpt_path = tmp.path().join("equipment.csv");
    let avail_path = tmp.path().join("availability.csv");
    fs::write(
        &eqpt_path,
        "EQPT_ID,GROUP_NAME,DATE,CAPACITY\nE1,ETCH,2027-01-01,100\nE2,ETCH,2027-01-01,200\nE3,LITHO,2027-01-02,150\n",
    )
    .unwrap();
    fs::write(&avail_path, "eqpt_id,uptime\nE1,99.5\nE3,95.0\n").unwrap();

    let profile =
        tat_csv_analyser_lib::engine::inspect_single_csv_impl(eqpt_path.to_str().unwrap()).unwrap();

    // 1. Lowercase column names + uppercase table name `DATA` + string literal preserved
    let res1 = tat_csv_analyser_lib::engine::run_explorer_sql_impl(
        &profile.result_id,
        "equipment",
        tmp.path().to_str(),
        "select group_name, date, sum(capacity) as total_cap from DATA where group_name = 'ETCH' group by group_name, date",
    )
    .unwrap();
    assert_eq!(res1.row_count, 1);
    assert_eq!(res1.columns, vec!["GROUP_NAME", "DATE", "total_cap"]);

    // 2. Mixed-case table names and mixed-case qualified columns across two CSVs with differing header cases
    let res2 = tat_csv_analyser_lib::engine::run_explorer_sql_impl(
        &profile.result_id,
        "equipment",
        tmp.path().to_str(),
        "SELECT e.eqpt_id, a.UPTIME FROM EQUIPMENT e LEFT JOIN AVAILABILITY a ON e.eqpt_id = a.EQPT_ID WHERE a.uptime IS NULL",
    )
    .unwrap();
    assert_eq!(res2.row_count, 1);
    let page = tat_csv_analyser_lib::engine::get_result_page_impl(&res2.result_id, 0, 10).unwrap();
    assert_eq!(page.rows[0][0], "E2");
}

#[test]
fn test_concat_matching_csvs_reordered_and_mismatch_error() {
    let tmp = tempdir().unwrap();
    let f1 = tmp.path().join("day1.csv");
    let f2 = tmp.path().join("day2.csv");
    let f_bad = tmp.path().join("other.csv");

    fs::write(&f1, "EQPT_ID,QTY,STATUS\nE1,10,OK\nE2,20,OK\n").unwrap();
    // Same columns, different order & lowercase headers
    fs::write(&f2, "status,eqpt_id,qty\nWARN,E3,30\n").unwrap();
    fs::write(&f_bad, "EQPT_ID,EXTRA_COL\nE9,99\n").unwrap();

    // 1. Matching CSVs combine cleanly with __source_file column
    let combined = tat_csv_analyser_lib::engine::concat_matching_csvs_impl(
        &[
            f1.to_string_lossy().to_string(),
            f2.to_string_lossy().to_string(),
        ],
        true,
        true,
    )
    .unwrap();

    assert_eq!(combined.file_count, 2);
    assert_eq!(combined.profile.row_count, 3);
    assert_eq!(
        combined.profile.columns,
        vec!["__source_file", "EQPT_ID", "QTY", "STATUS"]
    );
    assert_eq!(combined.per_file_rows[0].row_count, 2);
    assert_eq!(combined.per_file_rows[1].row_count, 1);

    let page =
        tat_csv_analyser_lib::engine::get_result_page_impl(&combined.profile.result_id, 0, 10)
            .unwrap();
    assert_eq!(page.rows[2], vec!["day2.csv", "E3", "30", "WARN"]);

    // 2. Mismatched columns fail with clear missing/extra details
    let err = tat_csv_analyser_lib::engine::concat_matching_csvs_impl(
        &[
            f1.to_string_lossy().to_string(),
            f_bad.to_string_lossy().to_string(),
        ],
        false,
        true,
    )
    .unwrap_err();
    assert!(err.contains("Column mismatch"));
    assert!(err.contains("EXTRA_COL"));
}

#[test]
fn test_delete_file_set_impl() {
    let tmp = tempdir().unwrap();
    write_starter_config(tmp.path());

    let mut slots = std::collections::BTreeMap::new();
    slots.insert(
        "temp_tbl".to_string(),
        tat_csv_analyser_lib::config::SlotSpec {
            required_columns: vec!["id".to_string()],
        },
    );
    tat_csv_analyser_lib::config::upsert_file_set_impl(
        tmp.path().to_str(),
        "TempSet",
        "Temporary file set",
        slots,
    )
    .unwrap();

    let loaded =
        tat_csv_analyser_lib::config::load_workspace_config_from_dir(tmp.path().to_str()).unwrap();
    assert!(loaded.file_sets.file_sets.contains_key("TempSet"));

    let deleted =
        tat_csv_analyser_lib::config::delete_file_set_impl(tmp.path().to_str(), "TempSet").unwrap();
    assert!(deleted);

    let after =
        tat_csv_analyser_lib::config::load_workspace_config_from_dir(tmp.path().to_str()).unwrap();
    assert!(!after.file_sets.file_sets.contains_key("TempSet"));
}

#[test]
fn test_auto_bootstrap_empty_config_dir() {
    let tmp = tempdir().unwrap();
    let fresh_cfg = tmp.path().join("brand_new_config");
    assert!(!fresh_cfg.exists());

    let loaded =
        tat_csv_analyser_lib::config::load_workspace_config_from_dir(fresh_cfg.to_str()).unwrap();
    assert!(fresh_cfg.join("file_sets.json").is_file());
    assert!(fresh_cfg.join("join_rules.json").is_file());
    assert!(loaded.file_sets.file_sets.is_empty());
    assert!(loaded.join_rules.is_empty());
}

#[test]
fn test_import_config_bundle_and_rules() {
    let tmp = tempdir().unwrap();
    let cfg_dir = tmp.path().join("cfg");
    let _ = tat_csv_analyser_lib::config::load_workspace_config_from_dir(cfg_dir.to_str()).unwrap();

    // 1. Import a full config bundle containing both file_sets and join_rules
    let bundle_path = tmp.path().join("shared_bundle.json");
    let bundle_json = r#"{
  "version": 2,
  "file_sets": {
    "AlphaSet": {
      "description": "Shared alpha file set",
      "slots": {
        "orders": { "required_columns": ["order_id"] },
        "items": { "required_columns": ["order_id", "sku"] }
      }
    }
  },
  "join_rules": [
    {
      "name": "check_orders_items",
      "group": "Order Checks",
      "description": "Verify orders match items",
      "left": { "file_set": "AlphaSet", "slot": "orders", "alias": "o" },
      "right": { "file_set": "AlphaSet", "slot": "items", "alias": "i" },
      "keys": [{ "left": "order_id", "right": "order_id", "trim": true, "case_insensitive": false }],
      "join_type": "left",
      "select_columns": { "left": [], "right": [] },
      "precheck": {
        "check_missing_columns": true,
        "flag_unmatched_left_keys": true,
        "flag_duplicate_right_keys": true,
        "sample_limit": 25
      },
      "save_as": null
    }
  ]
}"#;
    fs::write(&bundle_path, bundle_json).unwrap();

    let summary = tat_csv_analyser_lib::sql_converter::import_config_json_impl(
        cfg_dir.to_str(),
        bundle_path.to_str().unwrap(),
    )
    .unwrap();
    assert_eq!(summary.file_sets_imported, 1);
    assert_eq!(summary.rules_imported, 1);

    // 2. Import a single standalone rule JSON
    let single_rule_path = tmp.path().join("single_rule.json");
    let single_rule_json = r#"{
  "name": "check_orders_items_inner",
  "group": "Order Checks",
  "description": "Inner join check",
  "left": { "file_set": "AlphaSet", "slot": "orders", "alias": "o" },
  "right": { "file_set": "AlphaSet", "slot": "items", "alias": "i" },
  "keys": [{ "left": "order_id", "right": "order_id", "trim": true, "case_insensitive": false }],
  "join_type": "inner",
  "select_columns": { "left": [], "right": [] },
  "precheck": {
    "check_missing_columns": true,
    "flag_unmatched_left_keys": true,
    "flag_duplicate_right_keys": true,
    "sample_limit": 25
  },
  "save_as": null
}"#;
    fs::write(&single_rule_path, single_rule_json).unwrap();

    let summary2 = tat_csv_analyser_lib::sql_converter::import_config_json_impl(
        cfg_dir.to_str(),
        single_rule_path.to_str().unwrap(),
    )
    .unwrap();
    assert_eq!(summary2.file_sets_imported, 0);
    assert_eq!(summary2.rules_imported, 1);

    let reloaded =
        tat_csv_analyser_lib::config::load_workspace_config_from_dir(cfg_dir.to_str()).unwrap();
    assert!(reloaded.file_sets.file_sets.contains_key("AlphaSet"));
    assert_eq!(reloaded.join_rules.len(), 2);

    // 3. Re-importing the exact same bundle skips identical rules without duplicating or overwriting
    let summary_dup = tat_csv_analyser_lib::sql_converter::import_config_json_impl(
        cfg_dir.to_str(),
        bundle_path.to_str().unwrap(),
    )
    .unwrap();
    assert_eq!(summary_dup.rules_imported, 0);
    assert_eq!(summary_dup.rules_skipped_identical, 1);
    assert_eq!(summary_dup.rules_renamed_conflict, 0);

    // 4. Importing a conflicting rule + extra file set slot preserves local copies untouched
    let conflict_path = tmp.path().join("conflict_bundle.json");
    let conflict_json = r#"{
  "version": 2,
  "file_sets": {
    "AlphaSet": {
      "description": "Different description that should not overwrite",
      "slots": {
        "orders": { "required_columns": ["different_col"] },
        "shipments": { "required_columns": ["shipment_id"] }
      }
    }
  },
  "join_rules": [
    {
      "name": "check_orders_items",
      "group": "Order Checks",
      "description": "Modified incoming version",
      "left": { "file_set": "AlphaSet", "slot": "orders", "alias": "o" },
      "right": { "file_set": "AlphaSet", "slot": "items", "alias": "i" },
      "keys": [{ "left": "order_id", "right": "order_id", "trim": true, "case_insensitive": true }],
      "join_type": "inner",
      "select_columns": { "left": [], "right": [] },
      "precheck": {
        "check_missing_columns": true,
        "flag_unmatched_left_keys": true,
        "flag_duplicate_right_keys": true,
        "sample_limit": 25
      },
      "save_as": null
    }
  ]
}"#;
    fs::write(&conflict_path, conflict_json).unwrap();

    let summary_conflict = tat_csv_analyser_lib::sql_converter::import_config_json_impl(
        cfg_dir.to_str(),
        conflict_path.to_str().unwrap(),
    )
    .unwrap();
    assert_eq!(summary_conflict.file_sets_imported, 0);
    assert_eq!(summary_conflict.file_sets_merged, 1);
    assert_eq!(summary_conflict.rules_imported, 0);
    assert_eq!(summary_conflict.rules_renamed_conflict, 1);
    assert_eq!(
        summary_conflict.renamed_rule_names,
        vec!["check_orders_items_imported"]
    );

    let final_cfg =
        tat_csv_analyser_lib::config::load_workspace_config_from_dir(cfg_dir.to_str()).unwrap();
    let alpha = final_cfg.file_sets.file_sets.get("AlphaSet").unwrap();
    // Existing 'orders' slot was NOT overwritten, while new 'shipments' slot was merged in
    assert_eq!(alpha.slots.get("orders").unwrap().required_columns, vec!["order_id"]);
    assert!(alpha.slots.contains_key("shipments"));
    assert!(alpha.slots.contains_key("items"));
    // Existing local rule was NOT overwritten, and incoming conflict was kept as _imported
    assert_eq!(final_cfg.join_rules.len(), 3);
    let local_rule = final_cfg
        .join_rules
        .iter()
        .find(|r| r.name == "check_orders_items")
        .unwrap();
    assert_eq!(local_rule.join_type, "left");
    let imported_rule = final_cfg
        .join_rules
        .iter()
        .find(|r| r.name == "check_orders_items_imported")
        .unwrap();
    assert_eq!(imported_rule.join_type, "inner");
}

#[test]
fn test_non_utf8_latin1_and_bom_csv_support() {
    let tmp = tempdir().unwrap();
    let csv_path = tmp.path().join("windows_ansi.csv");

    // UTF-8 BOM + Windows-1252 / Latin-1 bytes: 0xB0 (°), 0xB5 (µ), 0xE9 (é), 0x96 (–)
    let mut bytes: Vec<u8> = vec![0xEF, 0xBB, 0xBF];
    bytes.extend_from_slice(b"EQPT_ID,TEMP_");
    bytes.push(0xB0);
    bytes.extend_from_slice(b"C,NOTE\nE1,25,Caf");
    bytes.push(0xE9);
    bytes.extend_from_slice(b" ");
    bytes.push(0x96);
    bytes.extend_from_slice(b" 5");
    bytes.push(0xB5);
    bytes.extend_from_slice(b"m\nE2,30,Normal\n");
    fs::write(&csv_path, &bytes).unwrap();

    // 1. Header reader handles BOM + non-UTF-8 header bytes
    let headers = tat_csv_analyser_lib::config::read_csv_headers(&csv_path).unwrap();
    assert_eq!(headers.len(), 3);
    assert_eq!(headers[0], "EQPT_ID");
    assert_eq!(headers[2], "NOTE");

    // 2. Single-CSV explorer & Polars parquet caching handle non-UTF-8 bytes cleanly
    let profile =
        tat_csv_analyser_lib::engine::inspect_single_csv_impl(csv_path.to_str().unwrap()).unwrap();
    assert_eq!(profile.row_count, 2);
    assert_eq!(profile.columns.len(), 3);

    let cached = tat_csv_analyser_lib::engine::cache_csv_to_parquet_impl(
        csv_path.to_str().unwrap(),
        "test_latin1",
    )
    .unwrap();
    assert!(std::path::Path::new(&cached).is_file());
}

#[test]
fn test_explorer_sql_spaced_csv_filenames() {
    let tmp = tempdir().unwrap();
    let eqpt_path = tmp.path().join("Equipment Info.csv");
    let avail_path = tmp.path().join("Availability Data.csv");
    fs::write(&eqpt_path, "EQPT_ID,GROUP\nE1,ETCH\nE2,LITHO\n").unwrap();
    fs::write(&avail_path, "eqpt_id,uptime\nE1,99.1\n").unwrap();

    let profile =
        tat_csv_analyser_lib::engine::inspect_single_csv_impl(eqpt_path.to_str().unwrap()).unwrap();

    // 1. Unquoted CSV filenames with spaces (auto-quoted by engine) + case-insensitive columns
    let res1 = tat_csv_analyser_lib::engine::run_explorer_sql_impl(
        &profile.result_id,
        "Equipment Info",
        tmp.path().to_str(),
        "SELECT e.eqpt_id, a.uptime FROM equipment info e LEFT JOIN availability data.csv a ON e.eqpt_id = a.eqpt_id WHERE a.uptime IS NULL",
    )
    .unwrap();
    assert_eq!(res1.row_count, 1);
    let page1 = tat_csv_analyser_lib::engine::get_result_page_impl(&res1.result_id, 0, 10).unwrap();
    assert_eq!(page1.rows[0][0], "E2");

    // 2. Explicitly double-quoted CSV filenames with spaces (as inserted by SQL autocomplete)
    let res2 = tat_csv_analyser_lib::engine::run_explorer_sql_impl(
        &profile.result_id,
        "Equipment Info",
        tmp.path().to_str(),
        r#"SELECT e.eqpt_id, a.uptime FROM "Equipment Info" e INNER JOIN "Availability Data" a ON e.eqpt_id = a.eqpt_id"#,
    )
    .unwrap();
    assert_eq!(res2.row_count, 1);
    let page2 = tat_csv_analyser_lib::engine::get_result_page_impl(&res2.result_id, 0, 10).unwrap();
    assert_eq!(page2.rows[0][0], "E1");
}

#[test]
fn test_non_join_sql_check_rule_and_pass_conditions() {
    let tmp = tempdir().unwrap();
    let cfg_dir = tmp.path().join("cfg");
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir).unwrap();

    // 1. Parse a non-join SELECT query in SQL Rule Generator
    let chain = tat_csv_analyser_lib::sql_converter::generate_rule_chain_from_sql_impl(
        "SELECT eqpt_id, capacity FROM equipment WHERE capacity <= 0",
        "oracle",
    )
    .unwrap();
    assert_eq!(chain.steps.len(), 1);
    assert_eq!(chain.steps[0].join_type, "sql_check");
    assert!(chain.steps[0].sql_query.as_deref().unwrap().contains("capacity <= 0"));

    // 2. Bootstrap config + CSV with 1 invalid row (capacity = 0)
    let _ = tat_csv_analyser_lib::config::load_workspace_config_from_dir(cfg_dir.to_str()).unwrap();
    let mut slots = std::collections::BTreeMap::new();
    slots.insert(
        "equipment".to_string(),
        tat_csv_analyser_lib::config::SlotSpec {
            required_columns: vec!["eqpt_id".to_string()],
        },
    );
    tat_csv_analyser_lib::config::upsert_file_set_impl(
        cfg_dir.to_str(),
        "Main",
        "Main files",
        slots,
    )
    .unwrap();

    fs::write(
        data_dir.join("equipment.csv"),
        "EQPT_ID,CAPACITY\nE1,100\nE2,0\nE3,50\n",
    )
    .unwrap();

    // Save two SQL check rules: strict (rows == 0 -> FAIL) and tolerant (rows <= 1 -> PASS)
    let strict_rule = serde_json::json!({
        "name": "check_no_zero_capacity",
        "group": "Data Quality",
        "description": "No equipment may have capacity <= 0",
        "left": { "file_set": "Main", "slot": "equipment" },
        "right": {},
        "keys": [],
        "join_type": "sql_check",
        "select_columns": { "left": [], "right": [] },
        "precheck": {
            "check_missing_columns": true,
            "flag_unmatched_left_keys": true,
            "flag_duplicate_right_keys": true,
            "sample_limit": 10
        },
        "save_as": null,
        "sql_query": "SELECT eqpt_id, capacity FROM equipment WHERE capacity <= 0",
        "pass_condition": { "mode": "zero_rows", "threshold": 0 }
    });
    let tolerant_rule = serde_json::json!({
        "name": "check_max_one_zero_capacity",
        "group": "Data Quality",
        "description": "Allow at most 1 zero-capacity row",
        "left": { "file_set": "Main", "slot": "equipment" },
        "right": {},
        "keys": [],
        "join_type": "sql_check",
        "select_columns": { "left": [], "right": [] },
        "precheck": {
            "check_missing_columns": true,
            "flag_unmatched_left_keys": true,
            "flag_duplicate_right_keys": true,
            "sample_limit": 10
        },
        "save_as": null,
        "sql_query": "SELECT eqpt_id, capacity FROM equipment WHERE capacity <= 0",
        "pass_condition": { "mode": "lte", "threshold": 1 }
    });

    tat_csv_analyser_lib::sql_converter::save_generated_rule_impl(
        cfg_dir.to_str(),
        strict_rule,
        "join_rules.json",
    )
    .unwrap();
    tat_csv_analyser_lib::sql_converter::save_generated_rule_impl(
        cfg_dir.to_str(),
        tolerant_rule,
        "join_rules.json",
    )
    .unwrap();

    let reports = tat_csv_analyser_lib::precheck::run_precheck_with_folder_impl(
        cfg_dir.to_str(),
        "Main",
        data_dir.to_str(),
        &HashMap::new(),
    )
    .unwrap();

    let strict_rep = reports
        .iter()
        .find(|r| r.rule_name == "check_no_zero_capacity")
        .unwrap();
    assert!(!strict_rep.passed);
    assert_eq!(strict_rep.sql_row_count, Some(1));
    assert!(!strict_rep.sample_unmatched_keys.is_empty());

    let tol_rep = reports
        .iter()
        .find(|r| r.rule_name == "check_max_one_zero_capacity")
        .unwrap();
    assert!(tol_rep.passed);
    assert_eq!(tol_rep.sql_row_count, Some(1));
}

#[test]
fn test_excel_export_and_inspect_roundtrip() {
    let tmp = tempdir().unwrap();
    let csv_path = tmp.path().join("sample.csv");
    let xlsx_path = tmp.path().join("exported.xlsx");
    fs::write(
        &csv_path,
        "EQPT_ID,GROUP_NAME,CAPACITY\nE1,ETCH,100\nE2,ETCH,250\nE3,LITHO,150\n",
    )
    .unwrap();

    // 1. Inspect CSV and export it to .xlsx
    let csv_profile =
        tat_csv_analyser_lib::engine::inspect_single_csv_impl(csv_path.to_str().unwrap()).unwrap();
    let exported = tat_csv_analyser_lib::engine::export_result_impl(
        &csv_profile.result_id,
        xlsx_path.to_str().unwrap(),
        "xlsx",
    )
    .unwrap();
    assert!(std::path::Path::new(&exported).is_file());

    // 2. List Excel sheets and inspect Sheet1
    let sheets =
        tat_csv_analyser_lib::engine::list_excel_sheets_impl(xlsx_path.to_str().unwrap()).unwrap();
    assert_eq!(sheets.len(), 1);

    let xl_profile = tat_csv_analyser_lib::engine::inspect_excel_sheet_impl(
        xlsx_path.to_str().unwrap(),
        Some(&sheets[0]),
        1,
    )
    .unwrap();
    assert_eq!(xl_profile.row_count, 3);
    assert_eq!(xl_profile.columns, vec!["EQPT_ID", "GROUP_NAME", "CAPACITY"]);

    // 3. Run a Polars SQL aggregation directly on the loaded Excel sheet (verifies numeric typing)
    let sql_res = tat_csv_analyser_lib::engine::run_explorer_sql_impl(
        &xl_profile.result_id,
        &sheets[0],
        None,
        "SELECT group_name, SUM(capacity) AS total_cap FROM data WHERE group_name = 'ETCH' GROUP BY group_name",
    )
    .unwrap();
    assert_eq!(sql_res.row_count, 1);
    let page = tat_csv_analyser_lib::engine::get_result_page_impl(&sql_res.result_id, 0, 10).unwrap();
    assert_eq!(page.rows[0], vec!["ETCH", "350"]);
}

#[test]
fn test_compare_two_csvs_key_and_row_modes() {
    let tmp = tempdir().unwrap();
    let left_path = tmp.path().join("baseline.csv");
    let right_path = tmp.path().join("target.csv");

    fs::write(
        &left_path,
        "EQPT_ID,STATUS,CAPACITY,ONLY_A\nE1,OK,100,x\nE2,OK,200,y\nE3,DOWN,50,z\n",
    )
    .unwrap();
    // Reordered rows, E2 modified capacity, E3 removed, E4 added, extra column ONLY_B
    fs::write(
        &right_path,
        "eqpt_id,capacity,status,ONLY_B\nE2,250,OK,b1\nE1,100,ok,b2\nE4,300,NEW,b3\n",
    )
    .unwrap();

    // 1. Key-based comparison (order-independent, trim+ci enabled)
    let key_diff = tat_csv_analyser_lib::engine::compare_two_csvs_impl(
        left_path.to_str().unwrap(),
        right_path.to_str().unwrap(),
        &["EQPT_ID".to_string()],
        true,
        500,
    )
    .unwrap();

    assert_eq!(key_diff.only_in_left_columns, vec!["ONLY_A"]);
    assert_eq!(key_diff.only_in_right_columns, vec!["ONLY_B"]);
    assert_eq!(key_diff.unchanged_count, 1); // E1 matched (OK == ok)
    assert_eq!(key_diff.modified_count, 1); // E2 capacity 200 -> 250
    assert_eq!(key_diff.removed_count, 1); // E3
    assert_eq!(key_diff.added_count, 1); // E4
    assert_eq!(key_diff.total_diff_rows, 3);

    let mod_row = key_diff.rows.iter().find(|r| r.status == "modified").unwrap();
    assert_eq!(mod_row.row_key, "E2");
    assert_eq!(mod_row.changed_col_indices, vec![2]); // CAPACITY index in common columns

    // Verify diff report exports cleanly to CSV
    let export_csv = tmp.path().join("diff_out.csv");
    let exported = tat_csv_analyser_lib::engine::export_result_impl(
        &key_diff.result_id,
        export_csv.to_str().unwrap(),
        "csv",
    )
    .unwrap();
    let content = fs::read_to_string(exported).unwrap();
    assert!(content.contains("200 -> 250"));

    // 2. Row-by-row comparison (empty key_columns)
    let row_diff = tat_csv_analyser_lib::engine::compare_two_csvs_impl(
        left_path.to_str().unwrap(),
        right_path.to_str().unwrap(),
        &[],
        true,
        500,
    )
    .unwrap();
    assert_eq!(row_diff.modified_count, 3);
    assert_eq!(row_diff.unchanged_count, 0);

    // 3. Per-status preview cap: even with max_diff_rows = 1, modified, removed, AND added rows
    // must each appear in `rows` instead of modified starving added rows.
    let capped = tat_csv_analyser_lib::engine::compare_two_csvs_impl(
        left_path.to_str().unwrap(),
        right_path.to_str().unwrap(),
        &["EQPT_ID".to_string()],
        true,
        1,
    )
    .unwrap();
    assert!(capped.rows.iter().any(|r| r.status == "modified"));
    assert!(capped.rows.iter().any(|r| r.status == "removed"));
    assert!(capped.rows.iter().any(|r| r.status == "added"));
}

#[test]
fn test_compare_two_folders_identical_changed_and_missing() {
    let tmp = tempdir().unwrap();
    let dir_a = tmp.path().join("run_a");
    let dir_b = tmp.path().join("run_b");
    fs::create_dir_all(&dir_a).unwrap();
    fs::create_dir_all(&dir_b).unwrap();

    // Identical file
    fs::write(dir_a.join("same.csv"), "ID,VAL\n1,10\n2,20\n").unwrap();
    fs::write(dir_b.join("same.csv"), "ID,VAL\n1,10\n2,20\n").unwrap();

    // Changed file (extra row + added/removed column)
    fs::write(dir_a.join("metrics.csv"), "ID,OLD_COL,VAL\n1,a,10\n").unwrap();
    fs::write(dir_b.join("metrics.csv"), "ID,VAL,NEW_COL\n1,15,x\n2,25,y\n").unwrap();

    // Only in A & Only in B
    fs::write(dir_a.join("removed_tbl.csv"), "ID\n1\n").unwrap();
    fs::write(dir_b.join("added_tbl.csv"), "ID\n9\n").unwrap();

    let res = tat_csv_analyser_lib::engine::compare_two_folders_impl(
        dir_a.to_str().unwrap(),
        dir_b.to_str().unwrap(),
    )
    .unwrap();

    assert_eq!(res.total_files, 4);
    assert_eq!(res.changed_count, 1);
    assert_eq!(res.identical_count, 1);
    assert_eq!(res.only_left_count, 1);
    assert_eq!(res.only_right_count, 1);

    // Changed file floats to the top
    assert_eq!(res.entries[0].file_name, "metrics.csv");
    assert_eq!(res.entries[0].status, "changed");
    assert_eq!(res.entries[0].left_row_count, Some(1));
    assert_eq!(res.entries[0].right_row_count, Some(2));
    assert_eq!(res.entries[0].removed_columns, vec!["OLD_COL"]);
    assert_eq!(res.entries[0].added_columns, vec!["NEW_COL"]);
}

#[test]
fn test_explorer_sql_cross_tab_join() {
    let tmp = tempdir().unwrap();
    let part1 = tmp.path().join("orders_jan.csv");
    let part2 = tmp.path().join("orders_feb.csv");
    let targets = tmp.path().join("targets.csv");

    fs::write(&part1, "ITEM_ID,QTY\nA1,10\nA2,20\n").unwrap();
    fs::write(&part2, "ITEM_ID,QTY\nA3,30\n").unwrap();
    fs::write(&targets, "ITEM_ID,TARGET_QTY\nA1,15\nA3,25\n").unwrap();

    // Tab 1: Combined CSV tab (not backed by a single CSV on disk)
    let combined = tat_csv_analyser_lib::engine::concat_matching_csvs_impl(
        &[
            part1.to_str().unwrap().to_string(),
            part2.to_str().unwrap().to_string(),
        ],
        false,
        true,
    )
    .unwrap();

    // Tab 2: Another open tab, renamed by the user (including a space)
    let target_profile =
        tat_csv_analyser_lib::engine::inspect_single_csv_impl(targets.to_str().unwrap()).unwrap();

    let extra_tables = vec![tat_csv_analyser_lib::engine::ExtraSqlTable {
        name: "target lookup".to_string(),
        result_id: target_profile.result_id.clone(),
    }];

    // Join Tab 1 (primary `all_orders`) with Tab 2 (`"target lookup"`) without any folderPath
    let sql_res = tat_csv_analyser_lib::engine::run_explorer_sql_with_extra_tables_impl(
        &combined.profile.result_id,
        "all_orders",
        None,
        "SELECT o.item_id, o.qty, t.target_qty FROM all_orders o INNER JOIN \"target lookup\" t ON o.item_id = t.item_id ORDER BY o.item_id",
        &extra_tables,
    )
    .unwrap();

    assert_eq!(sql_res.row_count, 2);
    assert!(sql_res
        .registered_tables
        .iter()
        .any(|t| t == "target lookup"));
    let page = tat_csv_analyser_lib::engine::get_result_page_impl(&sql_res.result_id, 0, 10).unwrap();
    assert_eq!(page.rows[0], vec!["A1", "10", "15"]);
    assert_eq!(page.rows[1], vec!["A3", "30", "25"]);
}

#[test]
fn test_csv_late_float_after_1000_integer_rows() {
    let tmp = tempdir().unwrap();
    let csv_path = tmp.path().join("equipment_availability.csv");

    let mut content = String::from("ID,AVAILABILITY\n");
    for i in 1..=1200 {
        content.push_str(&format!("E{i},100\n"));
    }
    content.push_str("E1201,86.5\n");
    fs::write(&csv_path, content).unwrap();

    let profile =
        tat_csv_analyser_lib::engine::inspect_single_csv_impl(csv_path.to_str().unwrap()).unwrap();
    assert_eq!(profile.row_count, 1201);

    let last_page =
        tat_csv_analyser_lib::engine::get_result_page_impl(&profile.result_id, 1200, 10).unwrap();
    assert_eq!(last_page.rows.len(), 1);
    assert_eq!(last_page.rows[0], vec!["E1201", "86.5"]);
}

#[test]
fn test_multi_column_filter_and_distinct_values() {
    let tmp = tempdir().unwrap();
    let csv_path = tmp.path().join("lots.csv");
    fs::write(
        &csv_path,
        "FAB,PRODUCT,REMARK\nFAB1,AF15,ok\nFAB1,AF20,\nFAB1,MB03,rush\nFAB2,AF15,ok\nFAB2,GY20,\nFAB2,GY24,hold\n",
    )
    .unwrap();

    let profile =
        tat_csv_analyser_lib::engine::inspect_single_csv_impl(csv_path.to_str().unwrap()).unwrap();
    assert_eq!(profile.row_count, 6);

    // 1. Two simultaneous filters (AND): FAB in ["FAB1"] AND PRODUCT contains "af"
    let filters = vec![
        tat_csv_analyser_lib::engine::ColumnFilterSpec {
            col: "FAB".to_string(),
            val: String::new(),
            nulls_only: false,
            selected_values: vec!["FAB1".to_string()],
        },
        tat_csv_analyser_lib::engine::ColumnFilterSpec {
            col: "PRODUCT".to_string(),
            val: "af".to_string(),
            nulls_only: false,
            selected_values: vec![],
        },
    ];
    let page = tat_csv_analyser_lib::engine::get_multi_filtered_result_page_impl(
        &profile.result_id,
        &filters,
        0,
        50,
    )
    .unwrap();
    assert_eq!(page.total_rows, 2);
    assert_eq!(page.rows[0], vec!["FAB1", "AF15", "ok"]);
    assert_eq!(page.rows[1], vec!["FAB1", "AF20", ""]);

    // 2. Filtering blank/null via selected_values: [""]
    let blank_filter = vec![tat_csv_analyser_lib::engine::ColumnFilterSpec {
        col: "REMARK".to_string(),
        val: String::new(),
        nulls_only: false,
        selected_values: vec!["".to_string()],
    }];
    let blank_page = tat_csv_analyser_lib::engine::get_multi_filtered_result_page_impl(
        &profile.result_id,
        &blank_filter,
        0,
        50,
    )
    .unwrap();
    assert_eq!(blank_page.total_rows, 2);

    // 3. Filtering nulls_only: true
    let null_filter = vec![tat_csv_analyser_lib::engine::ColumnFilterSpec {
        col: "REMARK".to_string(),
        val: String::new(),
        nulls_only: true,
        selected_values: vec![],
    }];
    let null_page = tat_csv_analyser_lib::engine::get_multi_filtered_result_page_impl(
        &profile.result_id,
        &null_filter,
        0,
        50,
    )
    .unwrap();
    assert_eq!(null_page.total_rows, 2);

    // 4. Cascading distinct values for PRODUCT when FAB = FAB1, capped to limit = 2
    let fab1_only = vec![tat_csv_analyser_lib::engine::ColumnFilterSpec {
        col: "FAB".to_string(),
        val: String::new(),
        nulls_only: false,
        selected_values: vec!["FAB1".to_string()],
    }];
    let distinct = tat_csv_analyser_lib::engine::get_column_distinct_values_impl(
        &profile.result_id,
        "PRODUCT",
        &fab1_only,
        None,
        2,
    )
    .unwrap();
    assert_eq!(distinct.total_distinct, 3);
    assert!(distinct.truncated);
    assert_eq!(distinct.values.len(), 2);
}

#[test]
fn test_explorer_column_sorting_numeric_and_nulls_last() {
    let tmp = tempdir().unwrap();
    let csv_path = tmp.path().join("sort_test.csv");
    fs::write(&csv_path, "VAL\n100\n9\n\n86.5\n").unwrap();

    let profile =
        tat_csv_analyser_lib::engine::inspect_single_csv_impl(csv_path.to_str().unwrap()).unwrap();
    assert_eq!(profile.row_count, 4);

    let asc_page = tat_csv_analyser_lib::engine::get_multi_filtered_sorted_result_page_impl(
        &profile.result_id,
        &[],
        Some("VAL"),
        false,
        0,
        50,
    )
    .unwrap();
    let asc_vals: Vec<String> = asc_page.rows.into_iter().map(|r| r[0].clone()).collect();
    assert_eq!(asc_vals, vec!["9.0", "86.5", "100.0", ""]);

    let desc_page = tat_csv_analyser_lib::engine::get_multi_filtered_sorted_result_page_impl(
        &profile.result_id,
        &[],
        Some("val"),
        true,
        0,
        50,
    )
    .unwrap();
    let desc_vals: Vec<String> = desc_page.rows.into_iter().map(|r| r[0].clone()).collect();
    assert_eq!(desc_vals, vec!["100.0", "86.5", "9.0", ""]);
}


