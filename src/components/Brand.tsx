// Brand mark "ligatura mi": an "m" whose second arch is broken so the last stem
// reads as an "i"; the green square dot is the "Zaplaceno" mark from the UI.
// Master SVGs and generated icons: design/brand + scripts/generate-brand-icons.sh.

export function BrandMark({ size = 24 }: { size?: number }) {
  return (
    <svg
      width={(size * 44) / 50}
      height={size}
      viewBox="0 0 44 50"
      fill="none"
      aria-hidden="true"
      className="brand__mark"
    >
      <path
        d="M4 50V22a9 9 0 0 1 18 0v28M22 22a9 9 0 0 1 9-9M40 22v28"
        stroke="currentColor"
        strokeWidth="8"
      />
      <rect x="36" width="8" height="8" fill="var(--brand-dot, #15803D)" />
    </svg>
  );
}

/** Wordmark "manymi" with the dot of the i drawn as the green "paid" square. */
export function BrandWord() {
  return (
    <span className="brand__word">
      manym<span className="brand__i">ı</span>
    </span>
  );
}
