# TatCsvAnalyser

A local-first desktop CSV pre-analysis and multi-step join workbench built with **Tauri v2**, **Rust + Polars**, and **React + TypeScript**.

## Key Features
- **Pre-Read File Set Prompt:** Prompts you to choose an active file set, working folder, and slot CSV files *before* any CSV file is read or scanned.
- **100% External JSON Config:** Define your own file sets, required columns (without filename patterns), and chained join rules in `config/file_sets.json`, `config/join_rules.json`, and `config/local_overrides.json` right next to `TatCsvAnalyser.exe` — no recompilation required.
- **Polars Pre-Analysis:** Header-only column validation before full scans, lazy key normalization (`trim`, `case_insensitive`, string cast), anti-join unmatched left key counts + samples, and duplicate right key detection.
- **Chained Multi-File Joins & Pagination:** Executes multi-step `save_as` / `from_output` pipelines with optional `.parquet` caching, virtualized paginated result previews (`@tanstack/react-virtual`), and `.parquet`/`.csv` exports.
- **SQL-to-Rule Generator:** Parses Oracle or Generic `SELECT ... JOIN ... ON ...` queries into reviewable JSON join rules with warnings for unsupported constructs.

## Download Windows Executable (No Local Build Tools Needed)
Every push to `main` automatically builds `TatCsvAnalyser.exe` on GitHub Actions (`windows-latest`):
1. Open the **Actions** tab → select the latest **Build Windows Executable** run.
2. Download the **`TatCsvAnalyser-Windows-Demo`** artifact zip.
3. Extract it and double-click `TatCsvAnalyser.exe` (follow `README_DEMO.md` inside the zip for step-by-step test cases).

## Local Development
```bash
npm install
npm run tauri dev
```
Run backend tests:
```bash
cargo test --manifest-path src-tauri/Cargo.toml
```
