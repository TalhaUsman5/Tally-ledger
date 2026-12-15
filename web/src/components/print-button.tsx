'use client';

import { Printer } from 'lucide-react';

/** Opens the browser's print dialog, where "Save as PDF" makes the PDF. */
export function PrintButton() {
  return (
    <button
      type="button"
      onClick={() => window.print()}
      className="touch-target inline-flex items-center gap-2 rounded-full bg-brand-800 px-4 py-2 text-sm font-bold text-white hover:bg-brand-900"
    >
      <Printer className="size-4" aria-hidden />
      Print or save as PDF
    </button>
  );
}
