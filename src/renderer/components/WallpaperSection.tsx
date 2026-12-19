// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-19.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-23: v3.4.0 Tivano/App/Views/Settings/WallpaperCard.swift and the
// BackdropOpacitySlider in AppearanceSettingsPage.swift. The frozen build
// paints the picture behind glass on a transparent window; this Electron
// window is opaque, so the slider honestly controls how strongly the picture
// shows through the app's own surfaces — never the desktop behind the window.
// Dropped pictures cross as bytes through wallpaper:install; the renderer
// never supplies a filesystem path.

import { useEffect, useState } from "react";
import { api, tryCall } from "../client";
import { useT } from "../locale";
import type { Settings } from "../../shared/types";
import {
  WALLPAPER_MAX_BYTES,
  isWallpaperName,
  wallpaperBlurPx,
} from "../../shared/wallpaper";
import {
  ChromeButton,
  ChromeCard,
  ChromeRow,
  ChromeRowDivider,
  ChromeSlider,
} from "./ChromeControls";

type InstallStatus =
  | { status: "installed"; file: string }
  | { status: "cancelled" }
  | { status: "notImage" }
  | { status: "tooLarge" }
  | { status: "error"; reason: string };

function SliderEnd(props: { filled: boolean }): React.JSX.Element {
  return (
    <svg className="slider-end" viewBox="0 0 12 12" aria-hidden="true">
      <circle
        cx="6"
        cy="6"
        r={props.filled ? 4 : 3.5}
        fill={props.filled ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1"
        strokeDasharray={props.filled ? undefined : "1.5 1.5"}
      />
    </svg>
  );
}

/** Clear glass on the left, a solid base on the right, and the stock reset
 *  once the slider leaves the stock look (BackdropOpacitySlider). */
export function BackdropOpacityControl(props: {
  value: number;
  stock: number;
  disabled?: boolean | undefined;
  onChange: (value: number) => void;
}): React.JSX.Element {
  const t = useT();
  const offStock = Math.abs(props.value - props.stock) >= 0.005;
  return (
    <div className="backdrop-opacity-control" aria-label={t("Window transparency")}>
      {offStock && (
        <ChromeButton
          size="compact"
          className="stock-reset"
          title={t("Back to the stock look")}
          aria-label={t("Back to the stock look")}
          disabled={props.disabled}
          onClick={() => props.onChange(props.stock)}
        >
          ↺
        </ChromeButton>
      )}
      <span title={t("Transparent")} className="slider-end-wrap">
        <SliderEnd filled={false} />
      </span>
      <ChromeSlider
        className="backdrop-opacity-slider"
        min={0}
        max={1}
        step={0.01}
        value={props.value}
        aria-label={t("Window transparency")}
        disabled={props.disabled}
        onChange={(e) => props.onChange(Number(e.target.value))}
      />
      <span title={t("Solid")} className="slider-end-wrap">
        <SliderEnd filled />
      </span>
    </div>
  );
}

/** WallpaperCard without a section wrapper: AppearanceSettingsPage places it
 *  inside the same Theme and style section as the theme card. */
export function WallpaperSection(props: {
  settings: Settings;
  disabled?: boolean | undefined;
}) {
  const t = useT();
  const { settings } = props;
  const disabled = !!props.disabled;
  const wp = settings.wallpaper;
  const [preview, setPreview] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [targeted, setTargeted] = useState(false);

  // Preview bytes come over `wallpaper:data` — the renderer never sees
  // a filesystem path, only a library basename it already knows.
  useEffect(() => {
    let live = true;
    if (!wp) {
      setPreview(null);
      return;
    }
    void api()
      .invoke("wallpaper:data", { file: wp.file })
      .then((r) => {
        if (live)
          setPreview((r as { dataUrl: string } | null)?.dataUrl ?? null);
      })
      .catch(() => live && setPreview(null));
    return () => {
      live = false;
    };
  }, [wp?.file]);

  const report = (r: InstallStatus) => {
    if (r.status === "notImage") setStatus(t("That is not a picture."));
    else if (r.status === "tooLarge") setStatus(t("That image is too large (25 MB max)."));
    else if (r.status === "error") setStatus(t("Could not use that picture."));
    else setStatus(null);
  };

  const choose = () => {
    if (disabled || installing) return;
    setInstalling(true);
    void api()
      .invoke("wallpaper:choose", {})
      .then((r) => report(r as InstallStatus))
      .catch(() => setStatus(t("Could not use that picture.")))
      .finally(() => setInstalling(false));
  };

  const installDrop = async (file: File) => {
    if (disabled || installing) return;
    if (!isWallpaperName(file.name)) {
      report({ status: "notImage" });
      return;
    }
    if (file.size > WALLPAPER_MAX_BYTES) {
      report({ status: "tooLarge" });
      return;
    }
    setInstalling(true);
    try {
      const data = new Uint8Array(await file.arrayBuffer());
      const r = (await api().invoke("wallpaper:install", { name: file.name, data })) as InstallStatus;
      report(r);
    } catch {
      setStatus(t("Could not use that picture."));
    } finally {
      setInstalling(false);
    }
  };

  const detail = status ?? (wp
    ? t("Fills the window edge to edge under the interface; the transparency slider controls how strongly it shows through the app surfaces")
    : t("A picture of your own behind the interface, mixed into the window by the transparency slider"));

  return (
    <ChromeCard className={`wp-card${disabled ? " disabled" : ""}`}>
      <button
        type="button"
        className={`wp-preview${preview ? "" : " empty"}${targeted ? " targeted" : ""}`}
        aria-label={t(wp ? "Wallpaper picture" : "Drop a picture here, or choose one")}
        disabled={disabled || installing}
        onClick={choose}
        onDragOver={(e) => {
          if (disabled) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          if (!targeted) setTargeted(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setTargeted(false);
        }}
        onDrop={(e) => {
          if (disabled) return;
          e.preventDefault();
          setTargeted(false);
          const file = Array.from(e.dataTransfer.files ?? [])[0];
          if (file) void installDrop(file);
          else report({ status: "notImage" });
        }}
      >
        {preview ? (
          <>
            <span
              className="wp-preview-image"
              style={{
                backgroundImage: `url(${preview})`,
                filter: `blur(${wallpaperBlurPx(wp?.softness ?? 0)}px)`,
              }}
            />
            <span className="wp-mock-window" aria-hidden="true">
              <span className="wp-mock-dots"><i /><i /><i /></span>
            </span>
          </>
        ) : (
          <span className="wp-empty-copy">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <rect x="3" y="5" width="18" height="14" rx="2" fill="none" stroke="currentColor" strokeWidth="1.4" />
              <circle cx="9" cy="10" r="1.6" fill="currentColor" />
              <path d="M4.5 18l5-5 3.2 3.2 2.5-2.5 4.3 4.3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
            </svg>
            <span>{t("Drop a picture here, or choose one")}</span>
          </span>
        )}
        {installing && <span className="wp-installing" role="status">…</span>}
      </button>
      <ChromeRowDivider />
      <ChromeRow
        title={t("Wallpaper")}
        detail={detail}
        control={
          <>
            {wp && (
              <ChromeButton
                destructive
                disabled={disabled || installing}
                onClick={() => {
                  setStatus(null);
                  tryCall("wallpaper:remove", {});
                }}
              >
                {t("Remove")}
              </ChromeButton>
            )}
            <ChromeButton disabled={disabled || installing} onClick={choose}>
              {wp ? t("Change…") : t("Choose…")}
            </ChromeButton>
          </>
        }
      />
      {wp && (
        <>
          <ChromeRowDivider />
          <ChromeRow
            title={t("Blur")}
            detail={t("Blurs the picture so text stays easy to read")}
            control={
              <div className="wp-softness-control" aria-label={t("Wallpaper softness")}>
                {wp.softness > 0.005 && (
                  <ChromeButton
                    size="compact"
                    className="stock-reset"
                    title={t("Back to sharp")}
                    aria-label={t("Back to sharp")}
                    disabled={disabled}
                    onClick={() => tryCall("wallpaper:softness", { softness: 0 })}
                  >
                    ↺
                  </ChromeButton>
                )}
                <span title={t("Sharp")} className="slider-end-wrap drop-sharp" />
                <ChromeSlider
                  className="wp-softness-slider"
                  min={0}
                  max={1}
                  step={0.01}
                  value={wp.softness}
                  aria-label={t("Wallpaper softness")}
                  disabled={disabled}
                  onChange={(e) =>
                    tryCall("wallpaper:softness", { softness: Number(e.target.value) })
                  }
                />
                <span title={t("Blurred")} className="slider-end-wrap drop-blurred" />
              </div>
            }
          />
        </>
      )}
    </ChromeCard>
  );
}
