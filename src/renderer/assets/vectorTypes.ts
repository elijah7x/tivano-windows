// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Extracted from Tivano for macOS v3.5.1 (3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b).
// Apple SF Symbols, SF fonts, and Droppy trademarks are strictly excluded.

export type VectorProps = Readonly<Record<string, string>>;

export type VectorShape =
  | { readonly tag: "path" | "rect" | "circle" | "ellipse"; readonly props: VectorProps }
  | { readonly tag: "g"; readonly props?: VectorProps; readonly children: readonly VectorShape[] };

export interface VectorGraphic {
  readonly viewBox: string;
  readonly shapes: readonly VectorShape[];
}
