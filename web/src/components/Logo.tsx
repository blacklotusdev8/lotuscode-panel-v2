import { useId } from "react";

export function LogoMark({ size = 28, className }: { size?: number; className?: string }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={`lg-${id}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#191614" />
          <stop offset="1" stopColor="#0c0b0b" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="16" fill={`url(#lg-${id})`} />
      <rect x="2" y="2" width="60" height="60" rx="14" fill="none" stroke="#fab283" strokeOpacity="0.32" strokeWidth="2" />
      <path d="M20 22l11 10-11 10" fill="none" stroke="#fab283" strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M34 42h11" fill="none" stroke="#9d7cd8" strokeWidth="5.5" strokeLinecap="round" />
    </svg>
  );
}

export function LogoWordmark({ suffix }: { suffix?: string }) {
  return (
    <span className="wordmark" aria-label="opencode">
      <span className="wordmark-open">open</span>
      <span className="wordmark-code">code</span>
      {suffix ? <span className="wordmark-suffix">{suffix}</span> : null}
    </span>
  );
}

export function GitHubIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 .5C5.73.5.5 5.73.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.56v-2.17c-3.2.69-3.87-1.37-3.87-1.37-.53-1.33-1.28-1.69-1.28-1.69-1.05-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11 11 0 0 1 5.8 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.41-2.69 5.38-5.25 5.67.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.73 18.27.5 12 .5z" />
    </svg>
  );
}
