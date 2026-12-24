// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Settings › Connections › MCP, ported from Tivano for macOS v3.4.0:
// Tivano/App/Views/Settings/MCPSettingsPage.swift, with the catalog and
// resolution rules in Tivano/Core/Models/MCPCatalog.swift,
// Tivano/Core/Models/MCPCustom.swift and
// Tivano/Services/MCP/MCPCatalogEntry+Resolve.swift. Windows keeps the
// frozen card/chip/detail structure and real probe handshakes. The Mac
// Keychain/OAuth proxy layer does not exist in this slice: keyed values
// remain plaintext in the local settings file and OAuth catalog entries
// are shown but not connectable, both stated honestly in the UI.

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { api, tryCall } from "../client";
import { useT } from "../locale";
import { translateNotice } from "../i18n";
import type { McpProbeResult, McpServerConfig, McpToolInfo } from "../../shared/mcp";
import {
  MCP_CATALOG,
  MCP_CATEGORY_ORDER,
  catalogEntry,
  catalogNeedsInput,
  resolveCatalogEntry,
  type McpCatalogEntry,
  type McpCategory,
} from "../../shared/mcpCatalog";
import type { Settings } from "../../shared/types";
import { WorkingSpinner } from "./SpinnerCells";
import { McpIcon } from "./BrandIcons";
import { playSettleChime } from "../settleChime";
import {
  ChromeButton,
  ChromeCard,
  ChromeSection,
  ChromeSegmentedPicker,
  ChromeSwitch,
  ChromeTextInput,
} from "./ChromeControls";

/** Shell-ish split kept for the original bounded slice's unit contract.
 *  The v3.4.0 custom editor itself uses one argument per line. */
export function splitArgs(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

/** Frozen MCPCustomServer.makeID: lowercase letters/digits, hyphenated,
 *  `custom-` in front, with a usable fallback for an unsluggable name. */
export function makeCustomServerId(name: string): string {
  let slug = "";
  let lastWasDash = true;
  for (const ch of name.toLowerCase()) {
    if (/^[\p{L}\p{N}]$/u.test(ch)) {
      slug += ch;
      lastWasDash = false;
    } else if (!lastWasDash) {
      slug += "-";
      lastWasDash = true;
    }
  }
  if (slug.endsWith("-")) slug = slug.slice(0, -1);
  return "custom-" + (slug === "" ? "server" : slug);
}

/** Frozen MCPCustomServer.validVariableKey. */
function validVariableKey(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key);
}

/** Frozen MCPCustomServer.validRemoteURL: https anywhere, http only on
 *  this computer, never empty or hostless. */
export function validRemoteUrl(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    const scheme = u.protocol.replace(":", "").toLowerCase();
    const host = u.hostname.toLowerCase();
    if (!host) return false;
    if (scheme !== "https" && scheme !== "http") return false;
    if (scheme === "http") return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host);
    return true;
  } catch {
    return false;
  }
}

type ProbeRow =
  | { kind: "waiting" }
  | { kind: "checking" }
  | { kind: "connected"; tools: McpToolInfo[]; serverName?: string | undefined; serverVersion?: string | undefined }
  | { kind: "failed"; text: string; detail?: string | undefined };

interface RowState {
  probe: ProbeRow;
  showTools: boolean;
  menuOpen: boolean;
}

interface CustomVariableDraft {
  key: string;
  value: string;
}

interface CustomDraft {
  editingId?: string | undefined;
  name: string;
  kind: "stdio" | "http";
  command: string;
  argsText: string;
  url: string;
  variables: CustomVariableDraft[];
}

const emptyCustomDraft = (): CustomDraft => ({
  name: "",
  kind: "stdio",
  command: "",
  argsText: "",
  url: "",
  variables: [],
});

function draftFromServer(s: McpServerConfig): CustomDraft {
  const vars = s.transport === "http" ? s.headers : s.env;
  return {
    editingId: s.id,
    name: s.name,
    kind: s.transport === "http" ? "http" : "stdio",
    command: s.command,
    argsText: s.args.join("\n"),
    url: s.url ?? "",
    variables: Object.entries(vars ?? {}).map(([key, value]) => ({ key, value })),
  };
}

function serverSummary(
  s: McpServerConfig,
  catalog: McpCatalogEntry | undefined,
  t: (key: string, ...vars: string[]) => string,
): string | null {
  if (catalog) return t(catalog.summary);
  if (s.transport === "http") {
    let host = s.url ?? "";
    try {
      host = new URL(s.url ?? "").host || host;
    } catch {
      // Keep the typed address verbatim when it is not a URL yet.
    }
    return t("Remote server at %@.", host);
  }
  const line = [s.command, ...s.args].filter((x) => x !== "").join(" ");
  return line ? t("Runs on this computer: %@.", line) : null;
}

function colorOf(e: McpCatalogEntry | undefined): string {
  return `#${(e?.color ?? 0x777777).toString(16).padStart(6, "0")}`;
}

function probeFailureText(
  s: McpServerConfig,
  r: Exclude<McpProbeResult, { status: "connected" }>,
  t: (key: string, ...vars: string[]) => string,
): { text: string; detail?: string | undefined } {
  switch (r.status) {
    case "missing":
      return {
        text:
          s.transport === "http"
            ? r.reason
              ? translateNotice(t, r.reason)
              : t("Nothing answered at that address. Check the address and try again.")
            : t("%@ isn't installed. Install it, then try again.", s.command),
      };
    case "exited":
      return {
        text:
          r.code === null
            ? t("The server quit.")
            : t("The server quit (exit %d). %@", String(r.code), r.stderr.trim()),
        detail: r.stderr || undefined,
      };
    case "timedOut":
      return { text: t("The server didn't answer in time.") };
    case "malformed":
      return {
        text:
          r.reason === "invalid tool list"
            ? t("The server sent an invalid tool list.")
            : t(
                "The server sent something unexpected: %@",
                r.reason ? translateNotice(t, r.reason) : t("invalid reply"),
              ),
      };
    default:
      return { text: r.reason ? translateNotice(t, r.reason) : t("Check failed") };
  }
}

export function McpSection(props: { settings: Settings; home: string }): React.JSX.Element {
  const t = useT();
  const settingsServers = useMemo(
    () => props.settings.mcpServers ?? [],
    [props.settings.mcpServers],
  );
  const [optimisticServers, setOptimisticServers] = useState<McpServerConfig[] | null>(null);
  const servers = optimisticServers ?? settingsServers;
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<"all" | McpCategory | "custom">("all");
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [customDraft, setCustomDraft] = useState<CustomDraft | null>(null);
  const [formErr, setFormErr] = useState<string | null>(null);
  const [aboutOpen, setAboutOpen] = useState(false);
  const mounted = useRef(true);
  const lastStatus = useRef(new Map<string, string>());

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    setOptimisticServers(null);
  }, [props.settings.mcpServers]);

  // Frozen MCPSettingsPage keeps connected servers live. The Windows slice
  // uses bounded probes as its connection check; opening the page starts one
  // probe for each enabled saved server, while disabled rows stay untouched.
  useEffect(() => {
    for (const s of servers) {
      if (s.enabled !== false && rows[s.id] === undefined) void probe(s);
    }
    // rows is the guard that prevents repeat spawns.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [servers, rows]);

  const picked = pickedId ? catalogEntry(pickedId) : undefined;
  const customServers = servers.filter((s) => !catalogEntry(s.id));
  const configuredIds = useMemo(() => new Set(servers.map((s) => s.id)), [servers]);

  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return MCP_CATALOG.filter((e) => {
      if (category !== "all" && category !== "custom" && e.category !== category) return false;
      if (category === "custom") return false;
      if (!q) return true;
      return [e.name, e.vendor, e.summary, ...e.sampleTools]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [category, query]);

  const filteredCustomServers = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return customServers;
    return customServers.filter((s) =>
      [s.name, s.command, s.url ?? "", ...(s.args ?? [])]
        .join(" ")
        .toLowerCase()
        .includes(q),
    );
  }, [customServers, query]);

  const setRow = (id: string, patch: Partial<RowState>) =>
    setRows((r) => ({
      ...r,
      [id]: {
        probe: { kind: "waiting" },
        showTools: false,
        menuOpen: false,
        ...r[id],
        ...patch,
      },
    }));

  const writeServers = async (next: McpServerConfig[]) => {
    setOptimisticServers(next);
    try {
      await api().invoke("settings:set", { mcpServers: next });
      setFormErr(null);
    } catch (e) {
      setFormErr(e instanceof Error ? e.message : String(e));
    }
  };

  const probe = async (s: McpServerConfig) => {
    const wasConnected = lastStatus.current.get(s.id) === "connected";
    lastStatus.current.set(s.id, "checking");
    setRow(s.id, { probe: { kind: "checking" }, showTools: false });
    try {
      const r = (await api().invoke("mcp:probe", {
        transport: s.transport ?? "stdio",
        command: s.command,
        args: s.args,
        env: s.env,
        ...(s.url ? { url: s.url } : {}),
        ...(s.headers ? { headers: s.headers } : {}),
      })) as McpProbeResult;
      if (!mounted.current) return;
      if (r.status === "connected") {
        if (
          !wasConnected &&
          !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
        )
          playSettleChime();
        setRow(s.id, {
          probe: {
            kind: "connected",
            tools: r.tools,
            serverName: r.serverName,
            serverVersion: r.serverVersion,
          },
        });
      } else {
        const failure = probeFailureText(s, r, t);
        setRow(s.id, { probe: { kind: "failed", ...failure } });
      }
      lastStatus.current.set(s.id, r.status);
    } catch (e) {
      if (mounted.current) {
        setRow(s.id, {
          probe: {
            kind: "failed",
            text: e instanceof Error ? translateNotice(t, e.message) : String(e),
          },
        });
      }
      lastStatus.current.set(s.id, "error");
    }
  };

  /** Frozen MCPKeyPanel: picking a keyed entry opens its keysURL in the
   *  browser as the panel appears — the steps below say it did. */
  const pick = (e: McpCatalogEntry) => {
    setPickedId(e.id);
    setCustomDraft(null);
    setFieldValues({});
    setFormErr(null);
    if (e.keysURL) tryCall("links:open-external", { url: e.keysURL });
  };

  /** Frozen MCPKeyPanel.pickPath: filesystem picks a folder; every other
   *  path-kind catalog field picks a file. */
  const browse = async (fieldKey: string) => {
    if (!picked) return;
    const r = (await api().invoke("mcp:pick", {
      dirs: picked.id === "filesystem",
    })) as { path: string | null };
    if (r.path) setFieldValues((v) => ({ ...v, [fieldKey]: r.path! }));
  };

  const connectCatalog = () => {
    if (!picked || picked.transport.kind === "oauth") return;
    const server = resolveCatalogEntry(picked, fieldValues, props.home);
    if (!server) return;
    if (configuredIds.has(server.id)) {
      setFormErr(t("A server named \"%@\" already exists.", picked.name));
      return;
    }
    server.enabled = true;
    const next = [...servers, server];
    void writeServers(next);
    void probe(server);
    setPickedId(null);
    setFieldValues({});
    setFormErr(null);
  };

  const removeServer = (s: McpServerConfig) => {
    void writeServers(servers.filter((x) => x.id !== s.id));
    setRows((r) => {
      const next = { ...r };
      delete next[s.id];
      return next;
    });
  };

  const setServerEnabled = (s: McpServerConfig, enabled: boolean) => {
    void writeServers(
      servers.map((x) => (x.id === s.id ? { ...x, enabled } : x)),
    );
    if (enabled) void probe({ ...s, enabled });
  };

  const validateCustom = (draft: CustomDraft): string | null => {
    const name = draft.name.trim();
    if (!name) return t("The server needs a name.");
    const id = draft.editingId ?? makeCustomServerId(name);
    if (servers.some((s) => s.id === id && s.id !== draft.editingId))
      return t("A server named \"%@\" already exists.", name);
    if (draft.kind === "stdio" && draft.command.trim() === "")
      return t("A stdio server needs a command.");
    if (draft.kind === "http" && !validRemoteUrl(draft.url))
      return t("The URL must start with https:// (or http:// for a local server).");
    const seen = new Set<string>();
    for (const variable of draft.variables) {
      const key = variable.key.trim();
      if (key === "") continue;
      if (!validVariableKey(key))
        return t(
          '"%@" is not a valid variable name: letters, digits, `_`, `-` and `.`, starting with a letter or `_`.',
          key,
        );
      const compare = draft.kind === "http" ? key.toLowerCase() : key;
      if (seen.has(compare)) return t("\"%@\" is listed twice.", key);
      seen.add(compare);
    }
    return null;
  };

  const saveCustom = () => {
    if (!customDraft) return;
    const error = validateCustom(customDraft);
    if (error) {
      setFormErr(error);
      return;
    }
    const name = customDraft.name.trim();
    const id = customDraft.editingId ?? makeCustomServerId(name);
    const variables = Object.fromEntries(
      customDraft.variables
        .map((v) => [v.key.trim(), v.value] as const)
        .filter(([key]) => key !== ""),
    );
    const args = customDraft.argsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const previous = servers.find((s) => s.id === id);
    const server: McpServerConfig =
      customDraft.kind === "http"
        ? {
            id,
            name,
            transport: "http",
            command: "",
            args: [],
            url: customDraft.url.trim(),
            ...(Object.keys(variables).length ? { headers: variables } : {}),
            enabled: previous?.enabled !== false,
          }
        : {
            id,
            name,
            transport: "stdio",
            command: customDraft.command.trim(),
            args,
            ...(Object.keys(variables).length ? { env: variables } : {}),
            enabled: previous?.enabled !== false,
          };
    const next = previous
      ? servers.map((s) => (s.id === id ? server : s))
      : [...servers, server];
    void writeServers(next);
    void probe(server);
    setCustomDraft(null);
    setPickedId(null);
    setFormErr(null);
  };

  const rowStatus = (s: McpServerConfig): { text: string; cls: string; detail?: string | undefined; tools: McpToolInfo[] } => {
    if (s.enabled === false) return { text: t("Disabled"), cls: "mcp-st", tools: [] };
    const row = rows[s.id]?.probe ?? { kind: "waiting" as const };
    if (row.kind === "waiting") return { text: t("Waiting"), cls: "mcp-st", tools: [] };
    if (row.kind === "checking") return { text: t("Connecting"), cls: "mcp-st mcp-st-busy", tools: [] };
    if (row.kind === "connected")
      return {
        text: t("Connected · %d tools", String(row.tools.length)),
        cls: "mcp-st mcp-st-ok",
        detail: row.serverName
          ? `${row.serverName}${row.serverVersion ? ` ${row.serverVersion}` : ""}`
          : undefined,
        tools: row.tools,
      };
    return { text: row.text, cls: "mcp-st mcp-st-bad", detail: row.detail, tools: [] };
  };

  const categoryTitle = (c: McpCategory): string => {
    switch (c) {
      case "developer": return t("Developer");
      case "browser": return t("Browser");
      case "search": return t("Search");
      case "work": return t("Work");
      case "data": return t("Data");
      case "cloud": return t("Cloud");
      case "knowledge": return t("Knowledge");
    }
  };

  const renderServerRow = (s: McpServerConfig, index: number): React.JSX.Element => {
    const catalog = catalogEntry(s.id);
    const st = rowStatus(s);
    const row = rows[s.id];
    const summary = serverSummary(s, catalog, t);
    const enabled = s.enabled !== false;
    const custom = catalog === undefined;
        return (
          <Fragment key={s.id}>
            {index > 0 && <div className="chrome-row-divider" />}
            <div className={`mcp-row mcp-v340-row${enabled ? "" : " disabled"}`} data-server={s.id}>
              <span className={`mcp-cat-mark${catalog?.monochrome || custom ? " mcp-cat-mono" : ""}`}>
                <McpIcon id={catalog?.id} color={colorOf(catalog)} monochrome={catalog?.monochrome || custom} size={22} />
              </span>
              <div className="mcp-v340-row-main">
                <div className="mcp-v340-row-title">
                  <strong>{s.name}</strong>
                  {custom && <span className="mcp-v340-custom-pill">{t("Custom")}</span>}
                </div>
                {summary && <div className="mcp-v340-summary">{summary}</div>}
                <div className={st.cls} title={st.detail}>
                  {row?.probe.kind === "checking" && (
                    <span className="mcp-spin" aria-hidden="true">
                      <WorkingSpinner cellSize={3} />
                    </span>
                  )}
                  {st.text}
                </div>
                {st.tools.length > 0 && (
                  <button
                    type="button"
                    className="mcp-tools-toggle settings-btn-compact"
                    onClick={() => setRow(s.id, { showTools: !row?.showTools })}
                  >
                    {row?.showTools ? t("Hide tools") : t("Show tools")}
                  </button>
                )}
                {row?.showTools && st.tools.length > 0 && (
                  <ul className="mcp-tools">
                    {st.tools.map((tool) => (
                      <li key={tool.name} title={tool.description}>
                        <span className="mono">{tool.name}</span>
                        {tool.description && <span className="mcp-tool-desc">{tool.description}</span>}
                      </li>
                    ))}
                  </ul>
                )}
                {row?.menuOpen && (
                  <div className="mcp-v340-menu" role="menu">
                    {custom && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setCustomDraft(draftFromServer(s));
                          setPickedId(null);
                          setRow(s.id, { menuOpen: false });
                        }}
                      >
                        {t("Edit")}
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      disabled={row?.probe.kind === "checking"}
                      onClick={() => {
                        setRow(s.id, { menuOpen: false });
                        void probe(s);
                      }}
                    >
                      {t("Try again")}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="destructive"
                      onClick={() => removeServer(s)}
                    >
                      {custom ? t("Remove") : t("Disconnect")}
                    </button>
                  </div>
                )}
              </div>
              <div className="mcp-v340-row-controls">
                <ChromeSwitch
                  aria-label={s.name}
                  checked={enabled}
                  onChange={(next) => setServerEnabled(s, next)}
                />
                <ChromeButton
                  iconOnly
                  className="mcp-v340-menu-button"
                  aria-label={t("Server options")}
                  title={t("Server options")}
                  aria-expanded={row?.menuOpen === true}
                  onClick={() => setRow(s.id, { menuOpen: !row?.menuOpen })}
                >
                  ⋯
                </ChromeButton>
              </div>
            </div>
          </Fragment>
        );

  };

  const serverChip = (e: McpCatalogEntry) => {
    const oauth = e.transport.kind === "oauth";
    const configured = configuredIds.has(e.id);
    return (
      <button
        key={e.id}
        type="button"
        className={`mcp-v340-chip${pickedId === e.id ? " selected" : ""}${configured ? " configured" : ""}`}
        data-entry={e.id}
        onClick={() => pick(e)}
      >
        <span className={`mcp-cat-mark${e.monochrome ? " mcp-cat-mono" : ""}`}>
          <McpIcon id={e.id} color={colorOf(e)} monochrome={e.monochrome} size={20} />
        </span>
        <span className="mcp-v340-chip-main">
          <span className="mcp-v340-chip-name">{e.name}</span>
          <span className="mcp-v340-chip-vendor">{e.vendor}</span>
        </span>
        <span className="mcp-v340-chip-state">
          {configured ? "✓" : oauth ? t("Needs sign-in") : catalogNeedsInput(e) ? t("Needs a key") : "+"}
        </span>
      </button>
    );
  };

  return (
    <div className="mcp-section" data-testid="mcp-section">
      <button
        type="button"
        className={`mcp-lead-card${aboutOpen ? " open" : ""}`}
        data-testid="mcp-about-toggle"
        aria-expanded={aboutOpen}
        onClick={() => setAboutOpen(!aboutOpen)}
      >
        <span className="mcp-lead-copy">
          <strong>{t("Connected servers take priority")}</strong>
          <span>
            {t(
              "Connect a server here and every chat can use it. Anything set up in a terminal or another app stays just as it is.",
            )}
          </span>
        </span>
        <span className="mcp-lead-chevron" aria-hidden="true">›</span>
      </button>
      {aboutOpen && (
        <div className="mcp-about-pop" data-testid="mcp-about-panel">
          <strong>{t("About connected servers")}</strong>
          <div className="mcp-about-row">
            <span aria-hidden="true">•</span>
            <span>{t("Keys are stored in plain text in the local settings file.")}</span>
          </div>
          <div className="mcp-about-row">
            <span aria-hidden="true">•</span>
            <span>{t("Disconnect to go back to your own setup")}</span>
          </div>
          <div className="mcp-about-row">
            <span aria-hidden="true">•</span>
            <span>{t("Every provider except Antigravity, whatever the model")}</span>
          </div>
        </div>
      )}

      {servers.some((x) => catalogEntry(x.id) !== undefined) && (
        <ChromeSection className="mcp-connected-section" title={t("Connected")}>
          <ChromeCard className="mcp-connected-card" data-testid="mcp-connected-list">
            {servers.filter((x) => catalogEntry(x.id) !== undefined).map(renderServerRow)}
          </ChromeCard>
        </ChromeSection>
      )}

      {customServers.length > 0 && (
        <ChromeSection className="mcp-custom-section" title={t("Custom")}>
          <ChromeCard className="mcp-connected-card" data-testid="mcp-custom-connected-list">
            {customServers.map(renderServerRow)}
          </ChromeCard>
        </ChromeSection>
      )}

      <ChromeSection className="mcp-add-section" title={t("Add a server")}>
      <ChromeCard className="mcp-v340-add-block" data-testid="mcp-add-block">
        <div className="mcp-v340-add-head">
          <ChromeTextInput
            className="mcp-v340-search"
            data-testid="mcp-search"
            value={query}
            placeholder={t("Search")}
            aria-label={t("Search")}
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="mcp-v340-categories" role="tablist" aria-label={t("Add a server")}>
          {(["all", ...MCP_CATEGORY_ORDER, "custom"] as const).map((c) => (
            <button
              key={c}
              type="button"
              role="tab"
              aria-selected={category === c}
              className={`mcp-v340-category${category === c ? " selected" : ""}`}
              data-category={c}
              onClick={() => {
                setCategory(c);
                setPickedId(null);
                if (c !== "custom") setCustomDraft(null);
              }}
            >
              {c === "all" ? t("All") : c === "custom" ? t("Custom") : categoryTitle(c)}
            </button>
          ))}
        </div>

        {category !== "custom" && (
          <div className="mcp-v340-chip-grid" data-testid="mcp-catalog">
            {filteredEntries.map(serverChip)}
            {filteredEntries.length === 0 && (
              <p className="mcp-v340-empty">{t("No servers match your search.")}</p>
            )}
          </div>
        )}

        {category === "custom" && (
          <div className="mcp-v340-chip-grid" data-testid="mcp-custom-list">
            {filteredCustomServers.map((s) => (
              <button
                key={s.id}
                type="button"
                className="mcp-v340-chip"
                data-server={s.id}
                onClick={() => {
                  setPickedId(null);
                  setCustomDraft(draftFromServer(s));
                  setFormErr(null);
                }}
              >
                <span className="mcp-cat-mark mcp-cat-mono">
                  <McpIcon monochrome size={20} />
                </span>
                <span className="mcp-v340-chip-main">
                  <span className="mcp-v340-chip-name">{s.name}</span>
                  <span className="mcp-v340-chip-vendor">{t("Custom")}</span>
                </span>
                <span className="mcp-v340-chip-state">{t("Edit")}</span>
              </button>
            ))}
            <button
              type="button"
              className="mcp-v340-chip mcp-v340-new-custom"
              data-testid="mcp-add-custom"
              onClick={() => {
                setPickedId(null);
                setCustomDraft(emptyCustomDraft());
                setFormErr(null);
              }}
            >
              <span className="mcp-v340-plus" aria-hidden="true">+</span>
              <span className="mcp-v340-chip-main">
                <span className="mcp-v340-chip-name">{t("Add server")}</span>
              </span>
            </button>
            {filteredCustomServers.length === 0 && query.trim() !== "" && (
              <p className="mcp-v340-empty">{t("No servers match your search.")}</p>
            )}
          </div>
        )}

        {picked && (
          <div className="mcp-form mcp-cat-form mcp-v340-detail" data-testid="mcp-cat-form">
            <div className="mcp-cat-form-head">
              <span className={`mcp-cat-mark${picked.monochrome ? " mcp-cat-mono" : ""}`}>
                <McpIcon id={picked.id} color={colorOf(picked)} monochrome={picked.monochrome} size={20} />
              </span>
              <strong>{picked.name}</strong>
              <span className="mcp-v340-detail-vendor">{picked.vendor}</span>
              <button
                type="button"
                className="mcp-cat-doc"
                onClick={() => tryCall("links:open-external", { url: picked.docsURL })}
              >
                {t("Docs")}
              </button>
              {picked.keysURL && (
                <button
                  type="button"
                  className="mcp-cat-doc mcp-cat-keys"
                  onClick={() => tryCall("links:open-external", { url: picked.keysURL! })}
                >
                  {t("Get a key")}
                </button>
              )}
            </div>
            <p className="codex-note">{t(picked.summary)}</p>
            <p className="mcp-v340-samples">{picked.sampleTools.slice(0, 4).join(" · ")}</p>
            {picked.transport.kind === "oauth" && (
              <p className="mcp-err" role="status">
                {t("This service signs in with a browser window — not supported in this build yet.")}
              </p>
            )}
            {picked.transport.kind !== "oauth" && (picked.fields ?? []).length > 0 && (
              <div className="mcp-cat-steps">
                {picked.keysURL ? (
                  <>
                    <div className="mcp-step">
                      <span className="mcp-step-n">1</span>
                      <span>
                        {t("The page is open in your browser")}
                        {" · "}
                        <button
                          type="button"
                          className="mcp-cat-doc"
                          onClick={() =>
                            tryCall("links:open-external", { url: picked.keysURL! })
                          }
                        >
                          {t("Open it again")}
                        </button>
                      </span>
                    </div>
                    <div className="mcp-step">
                      <span className="mcp-step-n">2</span>
                      <span>
                        {t("Copy the %@", picked.fields?.[0]?.label ? t(picked.fields[0].label) : t("key"))}
                      </span>
                    </div>
                    <div className="mcp-step">
                      <span className="mcp-step-n">3</span>
                      <span>{t("Paste it below and save")}</span>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="mcp-step">
                      <span className="mcp-step-n">1</span>
                      <span>
                        {t("Enter the %@", picked.fields?.[0]?.label ? t(picked.fields[0].label) : t("value"))}
                      </span>
                    </div>
                    <div className="mcp-step">
                      <span className="mcp-step-n">2</span>
                      <span>{t("Save")}</span>
                    </div>
                  </>
                )}
              </div>
            )}
            {picked.transport.kind !== "oauth" && (picked.fields ?? []).map((f) => (
              <label className="wt-field" key={f.key}>
                <span>
                  {t(f.label)}
                  {f.isRequired === false && <em className="mcp-cat-opt">{t("optional")}</em>}
                </span>
                <span className="mcp-cat-fieldrow">
                  <ChromeTextInput
                    className="wt-input mono"
                    data-field={f.key}
                    type={f.kind === "secret" ? "password" : "text"}
                    value={fieldValues[f.key] ?? ""}
                    placeholder={f.placeholder}
                    spellCheck={false}
                    onChange={(e) =>
                      setFieldValues((v) => ({ ...v, [f.key]: e.target.value }))
                    }
                  />
                  {f.kind === "path" && (
                    <ChromeButton
                      iconOnly
                      className="mcp-cat-browse"
                      title={t("Choose a file or folder")}
                      aria-label={t("Choose a file or folder")}
                      onClick={(e) => {
                        e.preventDefault();
                        void browse(f.key);
                      }}
                    >
                      …
                    </ChromeButton>
                  )}
                </span>
                {f.help && <span className="mcp-cat-help">{t(f.help)}</span>}
              </label>
            ))}
            {picked.transport.kind !== "oauth" && (picked.fields ?? []).length > 0 && (
              <p className="codex-note">
                {t("Keys are stored in plain text in the local settings file.")}
              </p>
            )}
            {formErr && <p className="mcp-err">{formErr}</p>}
            <div className="mcp-form-ops">
              <ChromeButton
                prominent
                className="mcp-cat-save"
                disabled={
                  picked.transport.kind === "oauth" ||
                  configuredIds.has(picked.id) ||
                  (picked.fields ?? []).some(
                    (f) =>
                      f.isRequired !== false &&
                      (fieldValues[f.key] ?? f.defaultValue ?? "").trim() === "",
                  )
                }
                onClick={connectCatalog}
              >
                {configuredIds.has(picked.id)
                  ? t("Connected")
                  : catalogNeedsInput(picked)
                    ? t("Save and connect")
                    : t("Connect")}
              </ChromeButton>
              <ChromeButton onClick={() => setPickedId(null)}>
                {t("Cancel")}
              </ChromeButton>
            </div>
          </div>
        )}

        {customDraft && (
          <div className="mcp-form mcp-v340-custom-editor" data-testid="mcp-custom-form">
            <div className="mcp-cat-form-head">
              <strong>{customDraft.editingId ? t("Edit") : t("Add server")}</strong>
            </div>
            <label className="wt-field">
              <span>{t("Name")}</span>
              <ChromeTextInput
                className="wt-input mcp-f-name"
                value={customDraft.name}
                placeholder={t("My server")}
                onChange={(e) => setCustomDraft({ ...customDraft, name: e.target.value })}
              />
            </label>
            <div className="wt-field mcp-f-transport">
              <span>{t("Type")}</span>
              <ChromeSegmentedPicker
                className="mcp-transport"
                ariaLabel={t("Type")}
                value={customDraft.kind}
                options={[
                  { value: "stdio" as const, label: t("Stdio command") },
                  { value: "http" as const, label: t("Streamable HTTP") },
                ]}
                onChange={(kind) => setCustomDraft({ ...customDraft, kind })}
              />
            </div>
            {customDraft.kind === "http" ? (
              <label className="wt-field">
                <span>{t("URL")}</span>
                <ChromeTextInput
                  className="wt-input mcp-f-url mono"
                  value={customDraft.url}
                  placeholder="https://localhost:3000/mcp"
                  spellCheck={false}
                  onChange={(e) => setCustomDraft({ ...customDraft, url: e.target.value })}
                />
              </label>
            ) : (
              <>
                <label className="wt-field">
                  <span>{t("Command")}</span>
                  <ChromeTextInput
                    className="wt-input mcp-f-command mono"
                    value={customDraft.command}
                    placeholder="npx"
                    spellCheck={false}
                    onChange={(e) => setCustomDraft({ ...customDraft, command: e.target.value })}
                  />
                </label>
                <label className="wt-field">
                  <span>{t("Arguments")}</span>
                  <textarea
                    className="wt-input mcp-f-args mono"
                    rows={4}
                    value={customDraft.argsText}
                    placeholder={t("One argument per line")}
                    spellCheck={false}
                    onChange={(e) => setCustomDraft({ ...customDraft, argsText: e.target.value })}
                  />
                </label>
              </>
            )}
            <div className="mcp-v340-variables">
              <div className="mcp-v340-variables-head">
                <span>{customDraft.kind === "http" ? t("Headers") : t("Environment")}</span>
                <ChromeButton
                  size="compact"
                  data-testid="mcp-add-variable"
                  onClick={() =>
                    setCustomDraft({
                      ...customDraft,
                      variables: [...customDraft.variables, { key: "", value: "" }],
                    })
                  }
                >
                  {t("Add variable")}
                </ChromeButton>
              </div>
              {customDraft.variables.map((variable, index) => (
                <div className="mcp-v340-variable-row" key={index}>
                  <ChromeTextInput
                    className="wt-input mono mcp-v340-variable-key"
                    value={variable.key}
                    placeholder={t("key")}
                    spellCheck={false}
                    onChange={(e) =>
                      setCustomDraft({
                        ...customDraft,
                        variables: customDraft.variables.map((v, i) =>
                          i === index ? { ...v, key: e.target.value } : v,
                        ),
                      })
                    }
                  />
                  <ChromeTextInput
                    className="wt-input mono mcp-v340-variable-value"
                    value={variable.value}
                    placeholder={t("value")}
                    spellCheck={false}
                    onChange={(e) =>
                      setCustomDraft({
                        ...customDraft,
                        variables: customDraft.variables.map((v, i) =>
                          i === index ? { ...v, value: e.target.value } : v,
                        ),
                      })
                    }
                  />
                  <ChromeButton
                    iconOnly
                    aria-label={t("Remove")}
                    title={t("Remove")}
                    onClick={() =>
                      setCustomDraft({
                        ...customDraft,
                        variables: customDraft.variables.filter((_, i) => i !== index),
                      })
                    }
                  >
                    ×
                  </ChromeButton>
                </div>
              ))}
              <p className="codex-note">
                {t("Variables are stored in plain text in the local settings file.")}
              </p>
            </div>
            {formErr && <p className="mcp-err">{formErr}</p>}
            <div className="mcp-form-ops">
              <ChromeButton prominent className="mcp-save" onClick={saveCustom}>
                {customDraft.editingId ? t("Save") : t("Add server")}
              </ChromeButton>
              <ChromeButton onClick={() => setCustomDraft(null)}>
                {t("Cancel")}
              </ChromeButton>
            </div>
          </div>
        )}
      </ChromeCard>
      </ChromeSection>
    </div>
  );
}
