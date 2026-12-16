# TatCsvAnalyser — Demo Walkthrough

## 1. Getting `TatCsvAnalyser.exe`
- **From GitHub Actions (No Local Build Tools Needed):**
  1. Open the repository's **Actions** tab → click the latest **Build Windows Executable** workflow run.
  2. Download the **`TatCsvAnalyser-Windows-Demo`** artifact zip and extract it anywhere on your Windows PC.
  3. Double-click **`TatCsvAnalyser.exe`** (it automatically reads the `config/` folder next to it).
- **Or Build Locally on Windows:**
  - Double-click **`build_demo_exe.bat`** (requires Node.js 20+, Rust MSVC, and Visual Studio C++ Build Tools).

---

## 2. Customizing for Your Own File Sets
`TatCsvAnalyser` is 100% config-driven. Edit `config/file_sets.json` and `config/join_rules.json` next to `TatCsvAnalyser.exe` to define your own file sets, required columns, and chained join rules—no recompilation needed.

---

## 3. TestCase 1 — Clean 2-Step Chained Join (`TestCase1_Clean_Chained_Join/`)
1. On launch, the **Pre-Read File Set Prompt** appears before any CSV is read.
2. Select **Active File Set**: `Primary`.
3. Pick **Working Folder**: `Demo\TestCase1_Clean_Chained_Join`.
4. Assign the 3 CSV slots:
   - `Primary.orders` → `orders.csv` *(row 2 has `" ORD_002 "` with spaces to demonstrate `trim: true`)*
   - `Primary.order_meta` → `order_meta.csv`
   - `Reference.item_catalog` → `item_catalog.csv`
5. Click **Confirm File Set & Unlock Workspace**.
6. On **File Sets & Pre-Check**, click **Run Pre-Analysis Check**:
   - **Expected:** All checks pass (`0` missing columns, `0` unmatched left keys, `0` duplicate right keys).
7. Switch to **Join Runner**, keep both steps checked (`step1_orders_with_meta` + `step2_add_item_catalog`), toggle **Use local .parquet cache**, and click **Run Selected Join Steps**:
   - **Expected:**
     - `orders_enriched`: 12 rows (`order_id, batch_id, item_id, amount, region`)
     - `orders_full_joined`: 12 rows (`order_id, batch_id, item_id, amount, region, category, unit_limit`)
   - Use pagination controls and **Export .csv / Export .parquet** to verify output.

---

## 4. TestCase 2 — Pre-Check Warnings & Missing Columns (`TestCase2_Precheck_Warnings/`)
1. Click **Change File Set / Folder** and point to `Demo\TestCase2_Precheck_Warnings`.
2. **Missing Column Check:**
   - Assign `Primary.orders` → `orders_missing_col.csv` and `Primary.order_meta` → `order_meta_duplicates.csv`.
   - Click **Run Pre-Analysis Check**.
   - **Expected:** Flags `Missing Left Columns: amount` via header-only inspection.
3. **Unmatched Left Keys & Duplicate Right Keys Check:**
   - Re-assign `Primary.orders` → `orders_unmatched_keys.csv` (keeping `order_meta_duplicates.csv`).
   - Click **Run Pre-Analysis Check**.
   - **Expected:**
     - `Unmatched Left Keys: 2` with samples `ORD_888`, `ORD_999`
     - `Duplicate Right Key Groups: 1` (`ORD_002`)

---

## 5. SQL Rule Generator (`sample_oracle_query.sql`)
1. Switch to **SQL Rule Generator**.
2. Paste Example 1 from `sample_oracle_query.sql`, select **Oracle SQL**, and click **Parse SQL**.
3. **Expected:** Extracts `left` join, `item_id = item_id` with `trim: true` and `case_insensitive: true`, populates projected columns, and previews valid JSON ready to copy or save to `join_rules.json` / `local_overrides.json`.
