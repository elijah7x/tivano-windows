// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
//
// Port of WeatherWindowThumbnail.swift (macOS v3.2.2): the miniature window in the
// Weather window picker. Both rounded rectangles are SwiftUI's own `.continuous`
// paths. macOS sets the base opacity per drawing operation, so overlaps darken;
// each element carries its own opacity here for the same result.

import type React from "react";
import type { WeatherWindowMode } from "../../shared/types";

const BASE_OPACITY = 0.45;

const WINDOW_OUTLINE =
  "M59.5 19V29.8567C59.5 32.0575 59.5 33.158 59.1254 34.3425C58.6547 35.6359 57.6359 36.6547 56.3425 37.1254C55.158 37.5 54.0575 37.5 51.8567 37.5H8.1433C5.9425 37.5 4.842 37.5 3.6575 37.1254C2.3641 36.6547 1.3453 35.6359 .8746 34.3425C.5 33.158 .5 32.0575 .5 29.8567V8.1433C.5 5.9425 .5 4.842 .8746 3.6575C1.3453 2.3641 2.3641 1.3453 3.6575 .8746C4.842 .5 5.9425 .5 8.1433 .5H51.8567C54.0575 .5 55.158 .5 56.3425 .8746C57.6359 1.3453 58.6547 2.3641 59.1254 3.6575C59.5 4.842 59.5 5.9425 59.5 8.1433Z";

const PORTHOLE_OUTLINE =
  "M20.5 11V11.6783C20.5 12.7788 20.5 13.329 20.3127 13.9213C20.0773 14.5679 19.5679 15.0773 18.9213 15.3127C18.329 15.5 17.7788 15.5 16.6783 15.5H6.3217C5.2212 15.5 4.671 15.5 4.0787 15.3127C3.4321 15.0773 2.9227 14.5679 2.6873 13.9213C2.5 13.329 2.5 12.7788 2.5 11.6783V10.3217C2.5 9.2212 2.5 8.671 2.6873 8.0787C2.9227 7.4321 3.4321 6.9227 4.0787 6.6873C4.671 6.5 5.2212 6.5 6.3217 6.5H16.6783C17.7788 6.5 18.329 6.5 18.9213 6.6873C19.5679 6.9227 20.0773 7.4321 20.3127 8.0787C20.5 8.671 20.5 9.2212 20.5 10.3217Z";

export function WeatherWindowThumbnail(props: { mode: WeatherWindowMode }): React.JSX.Element {
  return (
    <svg
      className="weather-thumb"
      data-mode={props.mode}
      width="60"
      height="38"
      viewBox="0 0 60 38"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {props.mode === "full" && <FullWeather />}
      <BaseWindow />
      {props.mode === "porthole" && <Porthole />}
    </svg>
  );
}

function BaseWindow(): React.JSX.Element {
  return (
    <g strokeOpacity={BASE_OPACITY} fillOpacity={BASE_OPACITY}>
      <path d={WINDOW_OUTLINE} />
      <path d="M22.5 1V37" strokeWidth="0.75" />
      <g fill="currentColor" stroke="none">
        <circle cx="4.5" cy="4" r="0.8" />
        <circle cx="7.5" cy="4" r="0.8" />
        <circle cx="10.5" cy="4" r="0.8" />
      </g>
      <path d="M3.5 19.5H16.5M3.5 23.5H13.5M3.5 27.5H18.5M3.5 31.5H14.5" />
      <path d="M27.5 13.5H50.5M27.5 18.5H46.5M27.5 23.5H41.5" />
    </g>
  );
}

function Porthole(): React.JSX.Element {
  return (
    <g strokeWidth="0.75">
      <path d={PORTHOLE_OUTLINE} />
      <path d="M3.5 13.5H19.5" />
      <path d="M4.8 10.8Q5.4 8.7 8 9.5Q10.3 8.4 11.2 10.8" />
      <g fill="currentColor" stroke="none">
        <circle cx="15.8" cy="9" r="1.3" />
        <path d="M15.8 10.1L17.5 12.9H14.1Z" />
      </g>
    </g>
  );
}

function FullWeather(): React.JSX.Element {
  return (
    <g strokeWidth="0.75">
      <path d="M55.962 6.9341A2.5 2.5 0 1 1 51.893 4.5849" strokeWidth="0.85" />
      <path d="M49.5 6.5H47.8M50.7 9.3L49.5 10.5M53.5 10.5V12.2" />
      <path d="M8 7.5L6.2 12.3M17.5 11.5L15.7 16.3M11.5 22L9.7 26.8M29.5 6.5L27.7 11.3M39.5 10.5L37.7 15.3M32.5 25.5L30.7 30.3M49.5 21.5L47.7 26.3" />
    </g>
  );
}
