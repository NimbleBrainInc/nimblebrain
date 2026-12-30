import { Cpu } from "lucide-react";

/**
 * Monochrome provider marks for the model selector (`ModelPicker`).
 *
 * Every mark prints in `currentColor` (one ink) so third-party model vendors
 * stay scannable at a glance without introducing multi-colour badges that would
 * compete with the single action accent (`BRAND.md`).
 */
export function ProviderIcon({
  provider,
  size = 13,
  className = "",
}: {
  provider: string;
  size?: number;
  className?: string;
}) {
  const key = provider.toLowerCase();
  const cls = `shrink-0 ${className}`.trim();

  switch (key) {
    case "anthropic":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="currentColor"
          className={cls}
          aria-hidden="true"
        >
          <path d="M13.83 4h3.07L22 20h-3.13l-1.05-3.43h-4.79L11.98 20H8.85l4.98-16Zm-.03 9.93h3.22l-1.61-5.3-1.61 5.3ZM7.05 4h3.06L5.13 20H2l5.05-16Z" />
        </svg>
      );
    case "openai":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={cls}
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" />
          <path d="M12 3v9l7.8 4.5M12 12 4.2 16.5M12 12V3" />
        </svg>
      );
    case "google":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="currentColor"
          className={cls}
          aria-hidden="true"
        >
          <path d="M12 2c.6 5.2 4.8 9.4 10 10-5.2.6-9.4 4.8-10 10-.6-5.2-4.8-9.4-10-10 5.2-.6 9.4-4.8 10-10Z" />
        </svg>
      );
    case "xai":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          className={cls}
          aria-hidden="true"
        >
          <path d="M5 19 19 5M14 5l5 14M5 5l5 5" />
        </svg>
      );
    case "cloudflare":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={cls}
          aria-hidden="true"
        >
          <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
        </svg>
      );
    default:
      return <Cpu style={{ width: size, height: size }} className={cls} aria-hidden="true" />;
  }
}
