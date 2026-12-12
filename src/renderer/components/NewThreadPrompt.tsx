// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-12.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Bounded port of Tivano/App/Views/Chat/NewThreadPrompt.swift (v3.2.2):
// the centred question and editable affiliation before a thread's first
// message. Moves go through threads:move-affiliation — the engine only
// allows them before the first message and main closes the thread's
// terminals, matching frozen. Bounded: "Add project…" uses the same
// name-first inline field the sidebar offers (projects:create auto-binds a
// managed directory); the frozen folder panel is not ported.

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChatThread, Project } from "../../shared/types";
import { rectToAnchor, type AnchorRect } from "../../shared/popoverAnchor";
import { canChangeThreadAffiliation } from "../../shared/threadAffiliation";
import { useT } from "../locale";
import { callApi, clientStore } from "../client";
import { anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";

export function NewThreadPrompt(props: {
  thread: ChatThread;
  project: Project | null;
  projects: Project[];
  /** Full thread list, used by the renderer half of the affiliation gate to
   *  refuse a chat that has helper/sub-agent descendants. */
  threads?: ChatThread[];
}): React.JSX.Element {
  const t = useT();
  const { thread, project, projects } = props;
  const [choosing, setChoosing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [moving, setMoving] = useState(false);
  const [newName, setNewName] = useState("");
  const [menuAnchor, setMenuAnchor] = useState<AnchorRect | null>(null);
  const movingRef = useRef(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // Renderer mirror of the frozen engine gate: helpers, sub-agent heads,
  // parents with descendants, branched/started/live chats cannot move.
  const canMove = canChangeThreadAffiliation(thread, props.threads ?? [thread]);

  // Frozen locationMenu: active projects first, shelved projects after them.
  const orderedProjects = [
    ...projects.filter((p) => !p.isShelved),
    ...projects.filter((p) => p.isShelved),
  ];
  const { popRef: menuRef, position: menuPos } = useAnchoredPopover<HTMLDivElement>({
    open: choosing,
    targetKey: choosing ? thread.id : null,
    initialAnchor: menuAnchor,
    anchorRef: buttonRef,
    estimatedSize: { width: 260, height: 340 },
    preferredSide: "bottom",
    align: "center",
    constrainSideHeight: true,
    gap: 4,
    layoutKey: `${orderedProjects.length}:${adding}:${moving}`,
  });

  useEffect(() => {
    if (!choosing) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (wrapRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setChoosing(false);
      setAdding(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setChoosing(false);
        setAdding(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [choosing]);

  const move = (projectId: string | null) => {
    if ((thread.projectId ?? null) === projectId) {
      setChoosing(false);
      return;
    }
    if (movingRef.current) return;
    const locationError = () => clientStore.reportError(
      `${t("Could not change thread location")}\n${t("Thread location can only be changed before the first message.")}`,
    );
    if (!canMove) {
      locationError();
      return;
    }
    // Frozen newThreadLocation write: moving an untouched draft retargets the
    // same thread, so the centred sentence changes with the selection at once.
    movingRef.current = true;
    setMoving(true);
    void callApi("threads:move-affiliation", { id: thread.id, projectId }).then((r) => {
      const res = r as { moved?: boolean } | undefined;
      if (res?.moved === false) {
        locationError();
        return;
      }
      setChoosing(false);
      setAdding(false);
    }).catch(() => {
      /* callApi already surfaced the banner */
    }).finally(() => {
      movingRef.current = false;
      setMoving(false);
    });
  };

  const submitNew = () => {
    const name = newName.trim();
    if (!name) return;
    void callApi("projects:create", { name }).then((r) => {
      const made = r as { project?: { id: string } } | { id?: string } | undefined;
      const id = (made as { project?: { id: string } })?.project?.id ?? (made as { id?: string })?.id;
      if (id) move(id);
    }).catch(() => {});
  };

  // LocalizedStringKey interpolation cannot style one substituted phrase in
  // the DOM. Splitting the localized pattern preserves every language's word
  // order while the project-name segment stays the accented button.
  const question = project
    ? t("What should we build in %@?", "@@split@@").split("@@split@@")
    : null;

  const menu = (
    <div
      ref={menuRef}
      className="ntp-menu"
      role="menu"
      aria-label={t("Choose thread location")}
      style={anchoredPopoverStyle(menuPos)}
    >
      <button
        type="button"
        role="menuitemradio"
        aria-checked={!thread.projectId}
        className="ntp-item"
        data-testid="location-standalone"
        disabled={!canMove || moving}
        onClick={() => move(null)}
      >
        <span className="ntp-check" aria-hidden="true">{!thread.projectId ? "✓" : ""}</span>
        <span className="ntp-name">{t("Work without a project")}</span>
      </button>
      <div className="ntp-sep" />
      <div className="ntp-head">{t("Projects")}</div>
      {orderedProjects.map((p) => (
        <button
          type="button"
          role="menuitemradio"
          aria-checked={thread.projectId === p.id}
          key={p.id}
          className="ntp-item"
          data-testid={`location-project-${p.id}`}
          disabled={!canMove || moving}
          onClick={() => move(p.id)}
        >
          <span className="ntp-check" aria-hidden="true">{thread.projectId === p.id ? "✓" : ""}</span>
          <span className="ntp-icon" aria-hidden="true">{p.icon ?? "📁"}</span>
          <span className="ntp-name">{p.name}</span>
        </button>
      ))}
      <div className="ntp-sep" />
      {adding ? (
        <div className="ntp-add">
          <input
            className="ntp-input"
            autoFocus
            value={newName}
            placeholder={t("Project name")}
            aria-label={t("Project name")}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitNew();
              if (e.key === "Escape") {
                e.stopPropagation();
                setAdding(false);
              }
            }}
          />
          <button type="button" className="btn" onClick={submitNew} disabled={!newName.trim()}>
            {t("Add")}
          </button>
        </div>
      ) : (
        <button type="button" className="ntp-item" data-testid="location-add-project" disabled={!canMove || moving} onClick={() => setAdding(true)}>
          <span className="ntp-check" aria-hidden="true" />
          <span className="ntp-icon" aria-hidden="true">＋</span>
          <span className="ntp-name">{t("Add project…")}</span>
        </button>
      )}
    </div>
  );

  const affilBtn = (title: string) => (
    <span className="ntp-affil" ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        className="ntp-link"
        title={title}
        aria-label={title}
        aria-haspopup="menu"
        aria-expanded={choosing}
        disabled={!canMove}
        onClick={(e) => {
          if (!choosing) setMenuAnchor(rectToAnchor(e.currentTarget.getBoundingClientRect()));
          setChoosing((c) => !c);
        }}
      >
        {title}
      </button>
      {choosing && createPortal(menu, document.body)}
    </span>
  );

  return (
    <div className="center-state ntp">
      {project ? (
        <div className="ntp-q">
          {question![0]}
          {affilBtn(project.name)}
          {question![1]}
        </div>
      ) : (
        <>
          <div className="ntp-q">{t("What should we build?")}</div>
          <p className="ntp-sub">
            {thread.projectId === null
              ? affilBtn(t("Work without a project"))
              : affilBtn(t("Choose another project"))}
          </p>
        </>
      )}
    </div>
  );
}
