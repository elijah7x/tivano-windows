// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-02.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F26 remainder, bounded slice: the user's own picture behind the
// content + the transparency slider. The frozen build paints it at
// backdropOpacity through a transparent window; this window is opaque,
// so the honest mapping is: the picture renders at that opacity over
// the solid base and softness maps to a CSS blur. Real window
// transparency, clearer glass, and the desktop scrim are out of slice —
// never faked.

/** Persisted wallpaper state — `file` is a basename inside the
 *  library's wallpaper directory, never a path the renderer named. */
export interface WallpaperSetting {
  file: string;
  /** 0 crisp → 1 fully blurred (frozen slider semantics). */
  softness: number;
}

/** The frozen transparency slider value. */
export const DEFAULT_BACKDROP_OPACITY = 0.5;

export const WALLPAPER_ACCEPTED = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp"]);
export const WALLPAPER_MAX_BYTES = 25 * 1024 * 1024;
export const WALLPAPER_DIR = "wallpaper";
export const WALLPAPER_FILE_RE = /^wallpaper-[0-9a-f-]{36}\.(png|jpe?g|webp|gif|bmp)$/;

export const isWallpaperName = (name: string): boolean =>
  WALLPAPER_ACCEPTED.has(name.slice(name.lastIndexOf(".") + 1).toLowerCase());

/** v3.4.0 WallpaperStore accepts a picture by type and then refuses bytes it
 *  cannot decode. Windows has no UTType image probe in the main process, so
 *  the bounded counterpart checks the magic bytes of every accepted family
 *  before the file is allowed into the library. */
export const hasWallpaperImageSignature = (data: Uint8Array): boolean => {
  const byte = (i: number): number => data[i] ?? -1;
  if (
    data.length >= 8 &&
    byte(0) === 0x89 && byte(1) === 0x50 && byte(2) === 0x4e && byte(3) === 0x47 &&
    byte(4) === 0x0d && byte(5) === 0x0a && byte(6) === 0x1a && byte(7) === 0x0a
  ) return true;
  if (data.length >= 3 && byte(0) === 0xff && byte(1) === 0xd8 && byte(2) === 0xff) return true;
  if (
    data.length >= 6 &&
    byte(0) === 0x47 && byte(1) === 0x49 && byte(2) === 0x46 && byte(3) === 0x38 &&
    (byte(4) === 0x37 || byte(4) === 0x39) && byte(5) === 0x61
  ) return true;
  if (data.length >= 2 && byte(0) === 0x42 && byte(1) === 0x4d) return true;
  return (
    data.length >= 12 &&
    byte(0) === 0x52 && byte(1) === 0x49 && byte(2) === 0x46 && byte(3) === 0x46 &&
    byte(8) === 0x57 && byte(9) === 0x45 && byte(10) === 0x42 && byte(11) === 0x50
  );
};

export const clampUnit = (v: number): number => Math.min(1, Math.max(0, v));

/** Frozen formula — how much of the picture is painted (rest is the
 *  solid base standing in for a desktop we cannot show through). */
export const wallpaperOpacity = (setting: number | undefined): number =>
  clampUnit(setting ?? DEFAULT_BACKDROP_OPACITY);

/** Softness → blur radius in px. Enough to keep text readable at 1
 *  while leaving the picture recognisable at ~0.3. */
export const wallpaperBlurPx = (softness: number): number =>
  Math.round(clampUnit(softness) * 28);
