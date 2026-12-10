// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-10.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-04 shared chrome controls. Ported from Tivano for macOS v3.2.2
// (7e5e17bdc440ac8c472460ab5e3b37bdb37d4660):
//   Tivano/UI/Chrome/Chrome.swift
//   Tivano/UI/Chrome/ChromePillButton.swift
//   Tivano/UI/Chrome/ChromeSegmentedPicker.swift
//   Tivano/UI/Chrome/AnchoredPopover.swift
// The platform translation keeps the frozen control metrics while replacing
// AppKit/SwiftUI controls with DOM elements that can be themed on Windows.

import {
  Children,
  Fragment,
  isValidElement,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { rectToAnchor, type AnchorRect } from "../../shared/popoverAnchor";
import { anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";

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
  value: string | number | undefined;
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
  const listId = useId();
  const { popRef, position } = useAnchoredPopover<HTMLDivElement>({
    open,
    targetKey: `${stringValue}:${options.length}`,
    ...(anchor ? { initialAnchor: anchor } : {}),
    anchorRef: triggerRef,
    estimatedSize: {
      width: Math.max(anchor?.width ?? 180, 180),
      height: Math.min(340, Math.max(42, options.length * 30 + 10)),
    },
    preferredSide: "bottom",
    align: "start",
    constrainSideHeight: true,
    gap: 4,
    margin: 8,
    maxWidth: 380,
    maxHeight: 340,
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
          : items[(Math.max(0, current) + delta + items.length) % items.length];
    next?.focus();
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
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
            ...(anchor ? { minWidth: Math.max(anchor.width, 120) } : {}),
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
                  <span className="chrome-select-option-label">{option.label}</span>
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
          if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openMenu();
          } else if (event.key === "Escape" && open) {
            event.preventDefault();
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
}

/** The page/panel text button of ChromePillButton.swift: 28px regular and
 *  24px compact, capsule-shaped, with one prominent accent treatment. */
export function ChromeButton(props: ChromeButtonProps): React.JSX.Element {
  const {
    size = "regular",
    prominent = false,
    iconOnly = false,
    className,
    type = "button",
    ...rest
  } = props;
  return (
    <button
      {...rest}
      type={type}
      className={cx(
        "chrome-btn",
        size === "compact" && "chrome-btn-compact",
        prominent && "primary chrome-btn-prominent",
        iconOnly && "chrome-btn-icon",
        className,
      )}
    />
  );
}

export function ChromeTextInput(
  props: InputHTMLAttributes<HTMLInputElement>,
): React.JSX.Element {
  const { className, ...rest } = props;
  return <input {...rest} className={cx("chrome-input", className)} />;
}

export function ChromeCheckbox(
  props: InputHTMLAttributes<HTMLInputElement>,
): React.JSX.Element {
  const { className, type: _type, ...rest } = props;
  return <input {...rest} type="checkbox" className={cx("chrome-checkbox", className)} />;
}

export function ChromeRadio(
  props: InputHTMLAttributes<HTMLInputElement>,
): React.JSX.Element {
  const { className, type: _type, ...rest } = props;
  return <input {...rest} type="radio" className={cx("chrome-radio", className)} />;
}

export function ChromeSlider(
  props: InputHTMLAttributes<HTMLInputElement>,
): React.JSX.Element {
  const { className, type: _type, ...rest } = props;
  return <input {...rest} type="range" className={cx("chrome-slider", className)} />;
}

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
      {...rest}
      type="button"
      role="switch"
      aria-checked={checked}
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

export interface ChromeSegmentedOption<Value extends string | number> {
  value: Value;
  label: string;
  title?: string | undefined;
}

export interface ChromeSegmentedPickerProps<Value extends string | number> {
  options: readonly ChromeSegmentedOption<Value>[];
  value: Value;
  onChange: (value: Value) => void;
  ariaLabel: string;
  disabled?: boolean | undefined;
  className?: string | undefined;
}

/** Direct translation of ChromeSegmentedPicker: one 28px capsule strip of
 *  22px segments, the selected segment filled with the theme accent wash. */
export function ChromeSegmentedPicker<Value extends string | number>(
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
