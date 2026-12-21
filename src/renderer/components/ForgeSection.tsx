// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-31.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Settings › Connections › Code hosts, bounded from Tivano for macOS v3.4.0:
// Tivano/App/Views/Settings/CodeHostsSection.swift. Windows keeps CLI
// presence and --version detection only. Sign-in state is never probed and
// no credential command is ever run; merge/PR flows that need a real forge
// CLI or OAuth stay honestly reported as unavailable.

import { Fragment, useEffect, useState } from "react";
import { useT } from "../locale";
import { api } from "../client";
import {
  ChromeButton,
  ChromeCard,
  ChromeRow,
  ChromeRowDivider,
  ChromeSection,
} from "./ChromeControls";

interface ForgeCliStatus {
  id: "gh" | "glab" | "origin" | "tea";
  label: string;
  forge: "github" | "gitlab" | "gitea" | "origin";
  found: boolean;
  version?: string;
  error?: string;
}

export function ForgeSection(props: {
  worktreesDir: string;
}): React.JSX.Element {
  const t = useT();
  const [rows, setRows] = useState<ForgeCliStatus[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const probe = () => {
    setErr(null);
    api()
      .invoke("forge:probe", {})
      .then((r) => setRows(r as ForgeCliStatus[]))
      .catch((e: Error) => setErr(e.message));
  };
  useEffect(probe, []);

  return (
    <ChromeSection
      className="forge-section"
      data-testid="forge-section"
      title={t("Code hosts")}
      trailing={
        <ChromeButton
          size="compact"
          className="forge-refresh"
          onClick={probe}
          disabled={rows === null && err === null}
        >
          {t("Re-check")}
        </ChromeButton>
      }
    >
      <ChromeCard>
        {rows === null && err === null && (
          <p className="codex-note" role="status">
            {t("Checking PATH for forge CLIs…")}
          </p>
        )}
        {err !== null && (
          <p className="codex-note forge-error" role="alert">
            {t("Probe failed")}: {err}
          </p>
        )}
        {rows?.map((r, index) => (
          <Fragment key={r.id}>
            {index > 0 && <ChromeRowDivider />}
            <ChromeRow
              className="forge-row"
              data-cli={r.id}
              title={r.forge === "github" ? "GitHub" : r.forge === "gitlab" ? "GitLab" : r.forge === "origin" ? "Cursor Origin" : "Gitea"}
              detail={r.found ? (r.version ?? t("found")) : t("not found on PATH")}
            />
          </Fragment>
        ))}
        {props.worktreesDir !== "" && (
          <>
            {(rows?.length ?? 0) > 0 && <ChromeRowDivider />}
            <ChromeRow
              className="forge-row forge-wt"
              data-cli="worktrees"
              title={t("Worktrees")}
              detail={<span className="forge-wt-dir" title={props.worktreesDir}>{props.worktreesDir}</span>}
              control={
                <ChromeButton
                  size="compact"
                  className="forge-wt-reveal"
                  onClick={() => void api().invoke("worktrees:reveal", {})}
                >
                  {t("Reveal")}
                </ChromeButton>
              }
            />
          </>
        )}
        <p className="codex-note">
          {t(
            "Pull requests and merges automatically use the host matching each repository",
          )}
        </p>
        <p className="codex-note">
          {t(
            "Merge/PR handoffs need the matching CLI on PATH. Sign-in is never probed — Tivano does not touch forge credentials, and browser sign-in needs a real authorization server this build does not have.",
          )}
        </p>
      </ChromeCard>
    </ChromeSection>
  );
}
