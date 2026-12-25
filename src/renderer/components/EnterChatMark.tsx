// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-25.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ported from Tivano for macOS v3.5.13: Tivano/UI/Common/EnterChatMark.swift.
// An arrow stepping through an open doorway: distinguishes "enter this
// sub-agent's chat" from the panel pop-out icon.

export function EnterChatMark(props: {
  size?: number | undefined;
  className?: string | undefined;
}): React.JSX.Element {
  const size = props.size ?? 12;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={props.className}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M9 1.5h3.2a2.3 2.3 0 0 1 2.3 2.3v8.4a2.3 2.3 0 0 1-2.3 2.3H9" />
      <path d="M1.2 8h9" />
      <path d="M6.8 4.6 10.2 8l-3.4 3.4" />
    </svg>
  );
}
