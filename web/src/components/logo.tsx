/** "Tally" mark: two ledger columns that balance. */
export function Logo({ className = '', light = false }: { className?: string; light?: boolean }) {
  return (
    <span className={`flex items-center gap-2 ${className}`}>
      <svg viewBox="0 0 32 32" className="size-8" aria-hidden>
        <rect width="32" height="32" rx="10" fill={light ? '#ffffff' : '#0e5436'} />
        <rect x="8" y="9" width="6.5" height="14" rx="3.25" fill={light ? '#0f7a4c' : '#8fd4b0'} />
        <rect x="17.5" y="13" width="6.5" height="10" rx="3.25" fill={light ? '#23a86c' : '#ffffff'} />
        <rect x="8" y="24.5" width="16" height="1.6" rx="0.8" fill={light ? '#0e5436' : '#c3ead5'} />
      </svg>
      <span className={`text-lg font-extrabold tracking-tight ${light ? 'text-white' : 'text-ink'}`}>Tally</span>
    </span>
  );
}
