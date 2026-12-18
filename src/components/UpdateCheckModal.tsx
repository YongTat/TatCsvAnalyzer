import React, { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  RefreshCw,
  WifiOff,
  X,
} from "lucide-react";

interface UpdateCheckModalProps {
  isOpen: boolean;
  currentVersion: string;
  onClose: () => void;
}

interface GithubReleaseAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

interface GithubRelease {
  tag_name: string;
  name: string;
  html_url: string;
  body: string;
  draft: boolean;
  prerelease: boolean;
  published_at: string;
  assets: GithubReleaseAsset[];
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  preRank: number; // 0 = alpha, 1 = beta, 2 = rc, 3 = stable
  preNum: number;
}

function parseVersion(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, "");
  const m = cleaned.match(
    /^(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)(?:\.?(\d+))?)?$/i
  );
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const preTag = (m[4] ?? "").toLowerCase();
  const preRank =
    preTag === "alpha"
      ? 0
      : preTag === "beta"
        ? 1
        : preTag === "rc"
          ? 2
          : 3;
  const preNum = m[5] ? Number(m[5]) : 0;
  return { major, minor, patch, preRank, preNum };
}

function isNewerVersion(latestTag: string, currentTag: string): boolean {
  if (latestTag.trim().toLowerCase() === currentTag.trim().toLowerCase()) {
    return false;
  }
  const a = parseVersion(latestTag);
  const b = parseVersion(currentTag);
  if (!a || !b) {
    // Non-semver build (e.g. main-abc1234): treat a published release tag as informational update
    return true;
  }
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  if (a.patch !== b.patch) return a.patch > b.patch;
  if (a.preRank !== b.preRank) return a.preRank > b.preRank;
  return a.preNum > b.preNum;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const RELEASES_API_URL =
  "https://api.github.com/repos/YongTat/TatCsvAnalyzer/releases?per_page=10";
const RELEASES_PAGE_URL =
  "https://github.com/YongTat/TatCsvAnalyzer/releases";

export const UpdateCheckModal: React.FC<UpdateCheckModalProps> = ({
  isOpen,
  currentVersion,
  onClose,
}) => {
  const [checking, setChecking] = useState(false);
  const [includePrereleases, setIncludePrereleases] = useState(true);
  const [latest, setLatest] = useState<GithubRelease | null>(null);
  const [checkedOnce, setCheckedOnce] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) return null;

  const handleCheckNow = async () => {
    setChecking(true);
    setError(null);
    setLatest(null);
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      const res = await fetch(RELEASES_API_URL, {
        headers: { Accept: "application/vnd.github+json" },
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (!res.ok) {
        throw new Error(`GitHub returned HTTP ${res.status}`);
      }
      const releases = (await res.json()) as GithubRelease[];
      const candidates = releases.filter(
        (r) => !r.draft && (includePrereleases || !r.prerelease)
      );
      if (candidates.length === 0) {
        setLatest(null);
        setCheckedOnce(true);
        return;
      }
      setLatest(candidates[0]);
      setCheckedOnce(true);
    } catch {
      setError(
        "Unable to reach GitHub (offline, corporate firewall, or timeout). TatCsvAnalyser continues to work 100% offline."
      );
    } finally {
      setChecking(false);
    }
  };

  const openUrl = async (url: string) => {
    try {
      await invoke("open_external_url", { url });
    } catch {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  };

  const exeAsset = latest?.assets.find((a) =>
    a.name.toLowerCase().endsWith(".exe")
  );
  const updateAvailable = latest
    ? isNewerVersion(latest.tag_name, currentVersion)
    : false;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-panel"
        style={{ maxWidth: 520, width: "92vw" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="row-flex"
          style={{ justifyContent: "space-between", marginBottom: 10 }}
        >
          <h2 className="card-title row-flex">
            <ArrowUpCircle size={17} color="#38bdf8" />
            Check for Updates
          </h2>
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
          className="report-card"
          style={{
            marginBottom: 12,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          <div>
            <div className="muted" style={{ fontSize: 11 }}>
              Installed Version
            </div>
            <div className="mono" style={{ fontSize: 14, fontWeight: 700 }}>
              {currentVersion}
            </div>
          </div>
          <div className="row-flex" style={{ gap: 10 }}>
            <label
              className="row-flex muted"
              style={{ fontSize: 12, gap: 5, cursor: "pointer" }}
            >
              <input
                type="checkbox"
                checked={includePrereleases}
                onChange={(e) => setIncludePrereleases(e.target.checked)}
              />
              Include alpha releases
            </label>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={handleCheckNow}
              disabled={checking}
            >
              <RefreshCw size={13} />
              {checking ? "Checking…" : "Check Now"}
            </button>
          </div>
        </div>

        <div className="muted" style={{ fontSize: 11, marginBottom: 12 }}>
          Offline by default — TatCsvAnalyser never connects to the internet in
          the background. Clicking <strong>Check Now</strong> only reads the
          public GitHub Releases list (no data or telemetry is sent).
        </div>

        {error && (
          <div className="alert alert-warn row-flex" style={{ gap: 8 }}>
            <WifiOff size={15} style={{ flexShrink: 0 }} />
            <span>{error}</span>
          </div>
        )}

        {checkedOnce && !error && !latest && (
          <div className="alert alert-ok">
            No matching releases found on GitHub yet.
          </div>
        )}

        {checkedOnce && !error && latest && !updateAvailable && (
          <div className="alert alert-ok row-flex" style={{ gap: 8 }}>
            <CheckCircle2 size={16} />
            <span>
              You are up to date! Latest release is{" "}
              <strong className="mono">{latest.tag_name}</strong>.
            </span>
          </div>
        )}

        {checkedOnce && !error && latest && updateAvailable && (
          <div
            className="report-card"
            style={{
              borderColor: "rgba(56, 189, 248, 0.55)",
              background: "rgba(56, 189, 248, 0.08)",
              marginBottom: 12,
            }}
          >
            <div
              className="row-flex"
              style={{ justifyContent: "space-between", marginBottom: 6 }}
            >
              <div style={{ fontWeight: 700, fontSize: 13, color: "#38bdf8" }}>
                New Version Available: <span className="mono">{latest.tag_name}</span>
              </div>
              {latest.prerelease && (
                <span className="badge badge-warn">Pre-release</span>
              )}
            </div>
            {latest.published_at && (
              <div className="muted" style={{ fontSize: 11, marginBottom: 8 }}>
                Published {new Date(latest.published_at).toLocaleString()}
              </div>
            )}
            {latest.body && (
              <pre
                className="code-block"
                style={{
                  maxHeight: 140,
                  overflowY: "auto",
                  fontSize: 11,
                  whiteSpace: "pre-wrap",
                  marginBottom: 10,
                }}
              >
                {latest.body.trim()}
              </pre>
            )}
            <div className="row-flex" style={{ gap: 8, flexWrap: "wrap" }}>
              {exeAsset && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => openUrl(exeAsset.browser_download_url)}
                >
                  <Download size={13} />
                  Download {exeAsset.name} ({formatBytes(exeAsset.size)})
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => openUrl(latest.html_url || RELEASES_PAGE_URL)}
              >
                <ExternalLink size={13} />
                Open Release Page
              </button>
            </div>
          </div>
        )}

        <div
          className="row-flex"
          style={{ justifyContent: "space-between", marginTop: 8 }}
        >
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => openUrl(RELEASES_PAGE_URL)}
          >
            <ExternalLink size={12} /> All Releases
          </button>
          <button type="button" className="btn btn-sm" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
