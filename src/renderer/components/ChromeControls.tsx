// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-10.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-04 shared chrome controls. Ported from Tivano for macOS v3.2.2
// (7e5e17bdc440ac8c472460ab5e3b37bdb37d4660):
//   Tivano/UI/Chrome/Chrome.swift
//   Tivano/UI/Chrome/ChromePillButton.swift
//   Tivano/UI/Chrome/ChromeSegmentedPicker.swift
//   Tivano/UI/Chrome/ChromeVisualPicker.swift
//   Tivano/UI/Chrome/Popovers.swift
//   Tivano/UI/Chrome/AnchoredPopover.swift
// The platform translation keeps the frozen control metrics while replacing
// AppKit/SwiftUI controls with DOM elements that can be themed on Windows.

import {
  Children,
  Fragment,
  forwardRef,
  isValidElement,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { rectToAnchor, type AnchorRect } from "../../shared/popoverAnchor";
import { anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";
import { TruncatedText } from "../textTruncation";

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map((part) => textOf(part)).join("");
  if (isValidElement(node)) {
    return textOf((node.props as { children?: ReactNode }).children);
  }
  return "";
}

/* --------------------------------------------------------------------------
 * Cards, sections and rows — Chrome.swift's settings building blocks.
 * ------------------------------------------------------------------------ */

export interface ChromeSectionProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  title: ReactNode;
  accessory?: ReactNode;
  trailing?: ReactNode;
  children?: ReactNode;
}

/** ChromeSection: a semibold secondary-color title, optional accessory and
 *  trailing control, then the section content. Settings pages use the frozen
 *  36px section separation and 12px title-to-card gap through CSS context. */
export function ChromeSection(props: ChromeSectionProps): React.JSX.Element {
  const { title, accessory, trailing, children, className, ...rest } = props;
  return (
    <section {...rest} className={cx("chrome-section", className)}>
      <div className="chrome-section-head">
        <h3 className="chrome-section-title">{title}</h3>
        {accessory}
        {trailing && (
          <>
            <span className="chrome-section-spacer" aria-hidden="true" />
            <span className="chrome-section-trailing">{trailing}</span>
          </>
        )}
      </div>
      {children}
    </section>
  );
}

export interface ChromeCardProps extends HTMLAttributes<HTMLDivElement> {
  children?: ReactNode;
}

/** ChromeCard: radius 16, fill = primary text at 3%, no border. */
export function ChromeCard(props: ChromeCardProps): React.JSX.Element {
  const { children, className, ...rest } = props;
  return (
    <div {...rest} className={cx("chrome-card", className)}>
      {children}
    </div>
  );
}

export interface ChromeRowProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  title: ReactNode;
  detail?: ReactNode;
  control?: ReactNode;
  children?: ReactNode;
}

/** ChromeRow: 16px leading padding, 10px control trailing padding, 11px
 *  vertical padding, title/detail lines separated by 2px and the control at
 *  the row's trailing edge. */
export function ChromeRow(props: ChromeRowProps): React.JSX.Element {
  const { title, detail, control, children, className, ...rest } = props;
  return (
    <div {...rest} className={cx("chrome-row", className)}>
      <div className="chrome-row-text">
        <div className="chrome-row-title">{title}</div>
        {detail !== undefined && detail !== null && detail !== "" && (
          <div className="chrome-row-detail">{detail}</div>
        )}
      </div>
      <span className="chrome-row-spacer" aria-hidden="true" />
      {(control || children) && (
        <div className="chrome-row-control">
          {control}
          {children}
        </div>
      )}
    </div>
  );
}

export function ChromeRowDivider(): React.JSX.Element {
  return <div className="chrome-row-divider" aria-hidden="true" />;
}

/* --------------------------------------------------------------------------
 * Tooltip. SwiftUI's `.help` is a native tooltip; Electron cannot reproduce
 * that platform control inside page content, so the Windows counterpart is
 * one shared tooltip bubble owned by the chrome kit. Its 1.5s hover pause
 * matches the delayed reveal of the native help tags `.help` produces,
 * while keyboard focus remains immediate.
 * ------------------------------------------------------------------------ */

export interface ChromeTooltipProps extends HTMLAttributes<HTMLSpanElement> {
  text: string;
  children?: ReactNode;
}

export function ChromeTooltip(props: ChromeTooltipProps): React.JSX.Element {
  const { text, children, className, ...rest } = props;
  return (
    <span {...rest} className={cx("chrome-tooltip-host", className)}>
      {children}
      <span className="chrome-tooltip" role="tooltip">
        {text}
      </span>
    </span>
  );
}

/* --------------------------------------------------------------------------
 * Popover menu primitives — Popovers.swift.
 * ------------------------------------------------------------------------ */

export interface PopoverMenuProps extends HTMLAttributes<HTMLDivElement> {
  scrolls?: boolean | undefined;
  children?: ReactNode;
}

/** PopoverMenu: one 6px-padded vertical stack, minimum width 210, maximum
 *  width 360, scrolling past the frozen 460px height cap. */
export const PopoverMenu = forwardRef<HTMLDivElement, PopoverMenuProps>(
  function PopoverMenu(props, ref): React.JSX.Element {
    const { scrolls = true, children, className, ...rest } = props;
    return (
      <div
        {...rest}
        ref={ref}
        className={cx("chrome-popover-menu", scrolls && "chrome-popover-menu-scrolls", className)}
      >
        {children}
      </div>
    );
  },
);

export function PopoverSectionHeader(props: {
  title: ReactNode;
  className?: string | undefined;
}): React.JSX.Element {
  return (
    <div className={cx("chrome-popover-section", props.className)}>
      {props.title}
    </div>
  );
}

export interface PopoverNoteProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
}

export function PopoverNote(props: PopoverNoteProps): React.JSX.Element {
  const { children, className, ...rest } = props;
  return <div {...rest} className={cx("chrome-popover-note", className)}>{children}</div>;
}

export function PopoverDivider(): React.JSX.Element {
  return <div className="chrome-popover-divider" aria-hidden="true" />;
}

export interface PopoverItemProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "title"> {
  title: ReactNode;
  tooltip?: string | undefined;
  detail?: ReactNode;
  checked?: boolean | undefined;
  destructive?: boolean | undefined;
  leading?: ReactNode;
}

/** Plain text of a node that contains no nested elements, or null when the
 *  node carries markup whose styling flattening would lose. */
function plainTextChildren(node: ReactNode): string | null {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) {
    let out = "";
    for (const part of node) {
      const text = plainTextChildren(part);
      if (text === null) return null;
      out += text;
    }
    return out;
  }
  return null;
}

interface PlainPopoverTitle {
  text: string;
  className?: string | undefined;
}

/** Popovers.swift truncates the row title in the middle whether it is the
 *  plain title or a rich titleText. The Windows counterpart measures plain
 *  text, so a title that is one element around pure text (the file, branch,
 *  project and group name rows) is flattened for measurement, keeping the
 *  wrapper's className on the measured span so font and measurement match.
 *  Titles with nested markup keep their structure and the CSS fallback. */
function plainPopoverTitle(title: ReactNode): PlainPopoverTitle | null {
  if (typeof title === "string" || typeof title === "number") {
    return { text: String(title) };
  }
  if (!isValidElement(title)) return null;
  const titleProps = title.props as { children?: ReactNode; className?: unknown };
  const text = plainTextChildren(titleProps.children);
  if (!text) return null;
  return {
    text,
    className: typeof titleProps.className === "string" ? titleProps.className : undefined,
  };
}

/** One 26px popover row. Choice rows keep the 14px check column whether or
 *  not they are the current value, as PopoverItem(isChecked:) does. */
export const PopoverItem = forwardRef<HTMLButtonElement, PopoverItemProps>(
  function PopoverItem(props, ref): React.JSX.Element {
    const {
      title,
      tooltip,
      detail,
      checked,
      destructive = false,
      leading,
      className,
      type = "button",
      ...rest
    } = props;
    const plainTitle = plainPopoverTitle(title);
    return (
      <button
        {...rest}
        ref={ref}
        type={type}
        title={tooltip}
        className={cx("chrome-popover-item", destructive && "destructive", className)}
      >
        {checked !== undefined && (
          <span className="chrome-popover-check" aria-hidden="true">
            {checked ? "✓" : ""}
          </span>
        )}
        {leading && <span className="chrome-popover-leading">{leading}</span>}
        {plainTitle
          ? <TruncatedText text={plainTitle.text} mode="middle" stableWidth className={cx("chrome-popover-text chrome-popover-text-measured", plainTitle.className)} />
          : <span className="chrome-popover-text">{title}</span>}
        {detail && <span className="chrome-popover-detail">{detail}</span>}
      </button>
    );
  },
);

interface ChromeSelectOption {
  value: string;
  label: string;
  title?: string | undefined;
  disabled?: boolean | undefined;
  group?: string | undefined;
}

function collectSelectOptions(children: ReactNode, group?: string): ChromeSelectOption[] {
  const out: ChromeSelectOption[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    const props = child.props as {
      children?: ReactNode;
      value?: unknown;
      label?: unknown;
      title?: unknown;
      disabled?: unknown;
    };
    if (child.type === Fragment) {
      out.push(...collectSelectOptions(props.children, group));
      return;
    }
    if (child.type === "optgroup") {
      const nextGroup = typeof props.label === "string" ? props.label : textOf(props.label as ReactNode);
      out.push(...collectSelectOptions(props.children, nextGroup));
      return;
    }
    if (child.type !== "option") return;
    const label = textOf(props.children);
    const rawValue = props.value;
    out.push({
      value: rawValue === undefined || rawValue === null ? label : String(rawValue),
      label,
      ...(typeof props.title === "string" ? { title: props.title } : {}),
      ...(props.disabled === true ? { disabled: true } : {}),
      ...(group ? { group } : {}),
    });
  });
  return out;
}

export interface ChromeSelectChangeEvent {
  target: { value: string };
}

export interface ChromeSelectProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "value" | "children" | "onChange"> {
  value: string | number | boolean | undefined;
  children?: ReactNode;
  onChange?: ((event: ChromeSelectChangeEvent) => void) | undefined;
}

/** Platform-neutral replacement for the native HTML select. The children keep
 *  the familiar option/optgroup shape at call sites, but they are data for the
 *  themed trigger and anchored listbox rather than rendered browser chrome. */
export function ChromeSelect(props: ChromeSelectProps): React.JSX.Element {
  const {
    value,
    children,
    onChange,
    className,
    disabled,
    onClick,
    onKeyDown,
    type: _type,
    ...rest
  } = props;
  const stringValue = value === undefined ? "" : String(value);
  const options = useMemo(() => collectSelectOptions(children), [children]);
  const selected = options.find((option) => option.value === stringValue);
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const portalHostRef = useRef<HTMLElement | null>(null);
  const typeaheadRef = useRef({ text: "", at: 0 });
  const listId = useId();
  const { popRef, position } = useAnchoredPopover<HTMLDivElement>({
    open,
    targetKey: `${stringValue}:${options.length}`,
    ...(anchor ? { initialAnchor: anchor } : {}),
    anchorRef: triggerRef,
    estimatedSize: {
      width: Math.max(anchor?.width ?? 210, 210),
      height: Math.min(460, Math.max(80, options.length * 26 + 12)),
    },
    preferredSide: "bottom",
    align: "start",
    constrainSideHeight: true,
    gap: 4,
    margin: 8,
    maxWidth: 360,
    maxHeight: 460,
    layoutKey: options.length,
  });

  const close = (): void => setOpen(false);
  const openMenu = (): void => {
    if (disabled) return;
    const trigger = triggerRef.current;
    if (trigger) {
      portalHostRef.current = trigger.closest<HTMLElement>("[data-chrome-select-boundary]");
      setAnchor(rectToAnchor(trigger.getBoundingClientRect()));
    } else {
      portalHostRef.current = null;
    }
    setOpen(true);
  };
  const choose = (nextValue: string): void => {
    onChange?.({ target: { value: nextValue } });
    setOpen(false);
    triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDownCapture = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDownCapture, true);
    return () => window.removeEventListener("keydown", onKeyDownCapture, true);
  }, [open]);

  useEffect(() => {
    if (!open || typeof document === "undefined" || typeof window === "undefined") return;
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onBlur = (): void => setOpen(false);
    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open, popRef]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const frame = window.requestAnimationFrame?.(() => {
      const root = popRef.current;
      if (!root) return;
      const selectedIndex = Math.max(0, options.findIndex((option) => option.value === stringValue));
      const item = root.querySelector<HTMLButtonElement>(`[data-select-index="${selectedIndex}"]`);
      item?.focus();
    });
    return () => {
      if (typeof frame === "number") window.cancelAnimationFrame?.(frame);
    };
  }, [open, options, popRef, stringValue]);

  const focusOptionAt = (index: number): void => {
    const root = popRef.current;
    if (!root) return;
    root.querySelector<HTMLButtonElement>(`[data-select-index="${index}"]`)?.focus();
  };

  const focusItem = (delta: number | "first" | "last"): void => {
    const root = popRef.current;
    if (!root) return;
    const items = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-select-index]"))
      .filter((item) => !item.disabled);
    if (items.length === 0) return;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    const current = items.findIndex((item) => item === active);
    const next =
      delta === "first"
        ? items[0]
        : delta === "last"
          ? items[items.length - 1]
          : current < 0
            ? delta > 0
              ? items[0]
              : items[items.length - 1]
            : items[(current + delta + items.length) % items.length];
    next?.focus();
  };

  const focusTypeahead = (key: string): void => {
    const now = Date.now();
    const previous = typeaheadRef.current;
    const text = now - previous.at <= 700 ? previous.text + key : key;
    typeaheadRef.current = { text, at: now };
    const needle = text.toLowerCase();
    const enabled = options
      .map((option, index) => ({ option, index }))
      .filter(({ option }) => option.disabled !== true);
    let match = enabled.find(({ option }) => option.label.toLowerCase().startsWith(needle));
    if (!match && /^(.)\1+$/.test(needle)) {
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const activeIndex = active instanceof HTMLButtonElement
        ? Number(active.dataset.selectIndex ?? -1)
        : -1;
      const letter = key.toLowerCase();
      const starts = enabled.filter(({ option }) => option.label.toLowerCase().startsWith(letter));
      match = starts.find(({ index }) => index > activeIndex) ?? starts[0];
    }
    if (match) focusOptionAt(match.index);
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Tab") {
      setOpen(false);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      focusItem(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusItem(-1);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusItem("first");
    } else if (event.key === "End") {
      event.preventDefault();
      focusItem("last");
    } else if (
      event.key.length === 1 &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      event.key !== " "
    ) {
      event.preventDefault();
      focusTypeahead(event.key);
    }
  };

  const menu = open && typeof document !== "undefined" && options.length > 0
    ? createPortal(
        <div
          ref={popRef}
          id={listId}
          className="chrome-select-popover"
          role="listbox"
          aria-label={rest["aria-label"]}
          style={anchoredPopoverStyle(position, {
            ...(anchor ? { minWidth: Math.max(anchor.width, 210) } : { minWidth: 210 }),
          })}
          onKeyDown={onMenuKeyDown}
        >
          {options.map((option, index) => {
            const previous = index > 0 ? options[index - 1] : undefined;
            const showGroup = option.group !== undefined && option.group !== previous?.group;
            return (
              <Fragment key={`${option.group ?? ""}:${option.value}:${index}`}>
                {showGroup && <div className="chrome-select-group">{option.group}</div>}
                <button
                  type="button"
                  role="option"
                  data-select-index={index}
                  data-select-value={option.value}
                  aria-selected={option.value === stringValue}
                  className={cx(
                    "chrome-select-option",
                    option.value === stringValue && "selected",
                  )}
                  title={option.title}
                  disabled={option.disabled === true}
                  onClick={() => choose(option.value)}
                >
                  <span className="chrome-select-check" aria-hidden="true">
                    {option.value === stringValue ? "✓" : ""}
                  </span>
                  <TruncatedText text={option.label} mode="middle" stableWidth className="chrome-select-option-label" />
                </button>
              </Fragment>
            );
          })}
        </div>,
        portalHostRef.current ?? document.body,
      )
    : null;

  return (
    <span className={cx("chrome-select", open && "open", disabled === true && "disabled")}>
      <button
        {...rest}
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        data-chrome-value={stringValue}
        className={cx("chrome-select-trigger", className)}
        disabled={disabled}
        onClick={(event) => {
          onClick?.(event);
          if (event.defaultPrevented) return;
          if (open) close();
          else openMenu();
        }}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (event.defaultPrevented) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (open) focusItem(event.key === "ArrowDown" ? 1 : -1);
            else openMenu();
          } else if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openMenu();
          } else if (event.key === "Escape" && open) {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        }}
      >
        <span className="chrome-select-value">{selected?.label ?? ""}</span>
        <span className="chrome-select-chevron" aria-hidden="true">
          ▾
        </span>
      </button>
      {menu}
    </span>
  );
}

export type ChromePillSize = "regular" | "compact";

export interface ChromeButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  size?: ChromePillSize | undefined;
  prominent?: boolean | undefined;
  iconOnly?: boolean | undefined;
  destructive?: boolean | undefined;
}

/** The page/panel text button of ChromePillButton.swift: 28px regular and
 *  24px compact, capsule-shaped, with one prominent accent treatment. */
export const ChromeButton = forwardRef<HTMLButtonElement, ChromeButtonProps>(
  function ChromeButton(props, ref): React.JSX.Element {
    const {
      size = "regular",
      prominent = false,
      iconOnly = false,
      destructive = false,
      className,
      type = "button",
      ...rest
    } = props;
    return (
      <button
        {...rest}
        ref={ref}
        type={type}
        className={cx(
          "chrome-btn",
          size === "compact" && "chrome-btn-compact",
          prominent && "primary chrome-btn-prominent",
          iconOnly && "chrome-btn-icon",
          destructive && "destructive",
          className,
        )}
      />
    );
  },
);

export const ChromeTextInput = forwardRef<
  HTMLInputElement,
  InputHTMLAttributes<HTMLInputElement>
>(function ChromeTextInput(props, ref): React.JSX.Element {
  const { className, ...rest } = props;
  return <input {...rest} ref={ref} className={cx("chrome-input", className)} />;
});

export const ChromeCheckbox = forwardRef<
  HTMLInputElement,
  InputHTMLAttributes<HTMLInputElement>
>(function ChromeCheckbox(props, ref): React.JSX.Element {
  const { className, type: _type, ...rest } = props;
  return <input {...rest} ref={ref} type="checkbox" className={cx("chrome-checkbox", className)} />;
});

export const ChromeRadio = forwardRef<
  HTMLInputElement,
  InputHTMLAttributes<HTMLInputElement>
>(function ChromeRadio(props, ref): React.JSX.Element {
  const { className, type: _type, ...rest } = props;
  return <input {...rest} ref={ref} type="radio" className={cx("chrome-radio", className)} />;
});

export const ChromeSlider = forwardRef<
  HTMLInputElement,
  InputHTMLAttributes<HTMLInputElement>
>(function ChromeSlider(props, ref): React.JSX.Element {
  const { className, type: _type, style, ...rest } = props;
  const lo = props.min !== undefined ? Number(props.min) : 0;
  const hi = props.max !== undefined ? Number(props.max) : 100;
  const cur =
    props.value !== undefined
      ? Number(props.value)
      : props.defaultValue !== undefined
        ? Number(props.defaultValue)
        : lo;
  const pct = hi > lo && Number.isFinite(cur)
    ? Math.max(0, Math.min(100, ((cur - lo) / (hi - lo)) * 100))
    : 0;
  const sliderStyle = {
    ...(style ?? {}),
    "--slider-pct": `${pct}%`,
  } as React.CSSProperties;
  return (
    <input
      {...rest}
      ref={ref}
      type="range"
      style={sliderStyle}
      className={cx("chrome-slider", className)}
    />
  );
});

export interface ChromeSwitchProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange"> {
  checked: boolean;
  onChange?: ((checked: boolean) => void) | undefined;
}

/** SwiftUI Toggle(.switch) translated as a button with role=switch so the
 *  track and knob can follow the theme instead of browser form chrome. */
export function ChromeSwitch(props: ChromeSwitchProps): React.JSX.Element {
  const { checked, onChange, className, onClick, type: _type, ...rest } = props;
  return (
    <button
      aria-checked={checked}
      {...rest}
      type="button"
      role="switch"
      className={cx("chrome-switch", checked && "on", className)}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) onChange?.(!checked);
      }}
    >
      <span className="chrome-switch-knob" aria-hidden="true" />
    </button>
  );
}

export interface ChromeSegmentedOption<Value extends string | number | boolean> {
  value: Value;
  label: ReactNode;
  title?: string | undefined;
}

export interface ChromeSegmentedPickerProps<Value extends string | number | boolean> {
  options: readonly ChromeSegmentedOption<Value>[];
  value: Value;
  onChange: (value: Value) => void;
  ariaLabel: string;
  disabled?: boolean | undefined;
  className?: string | undefined;
}

/** Direct translation of ChromeSegmentedPicker: one 28px capsule strip of
 *  22px segments, the selected segment filled with the theme accent wash. */
export function ChromeSegmentedPicker<Value extends string | number | boolean>(
  props: ChromeSegmentedPickerProps<Value>,
): React.JSX.Element {
  const { options, value, onChange, ariaLabel, disabled, className } = props;
  return (
    <div className={cx("chrome-segmented", className)} role="group" aria-label={ariaLabel}>
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={String(option.value)}
            type="button"
            className={cx("chrome-segment", selected && "selected")}
            aria-pressed={selected}
            title={option.title}
            disabled={disabled}
            onClick={() => {
              if (!selected) onChange(option.value);
            }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/* --------------------------------------------------------------------------
 * Visual picker — ChromeVisualPicker.swift.
 * ------------------------------------------------------------------------ */

export interface ChromeVisualPickerOption<Value extends string | number | boolean> {
  value: Value;
  label: string;
  title?: string | undefined;
  className?: string | undefined;
  dataAttributes?: Record<string, string> | undefined;
}

export interface ChromeVisualPickerProps<Value extends string | number | boolean> {
  options: readonly ChromeVisualPickerOption<Value>[];
  value: Value;
  onChange: (value: Value) => void;
  ariaLabel: string;
  renderPreview: (value: Value, selected: boolean) => ReactNode;
  disabled?: boolean | undefined;
  className?: string | undefined;
}

/** One tile per option. Every stacked tile is 76x48 with radius 6; the
 *  selected tile carries a 2px accent ring 3px outside the tile and its name
 *  sits 6px below. */
export function ChromeVisualPicker<Value extends string | number | boolean>(
  props: ChromeVisualPickerProps<Value>,
): React.JSX.Element {
  const { options, value, onChange, ariaLabel, renderPreview, disabled, className } = props;
  return (
    <div
      className={cx("chrome-visual-picker", className)}
      role="radiogroup"
      aria-label={ariaLabel}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={String(option.value)}
            type="button"
            role="radio"
            aria-checked={selected}
            className={cx("chrome-visual-tile", selected && "selected", option.className)}
            title={option.title ?? option.label}
            disabled={disabled}
            onClick={() => {
              if (!selected) onChange(option.value);
            }}
            {...(option.dataAttributes ?? {})}
          >
            <span className="chrome-visual-stage" aria-hidden="true">
              {renderPreview(option.value, selected)}
            </span>
            <span className="chrome-visual-caption">{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
