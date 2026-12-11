import React from 'react';
import { AlertTriangle } from 'lucide-react';
import { firmwareStateMessage } from '../constants/firmwareRecovery.mjs';

export default function FirmwareStateBanner({ firmwareState }) {
  const recovery = firmwareState?.firmwareRecovery === true;
  if (!recovery && firmwareState?.configResponsive !== false) return null;

  return (
    <div role="alert" className={`flex shrink-0 items-center gap-2 border-b px-4 py-2 text-sm font-semibold ${
      recovery
        ? 'border-red-300 bg-red-100 text-red-900 dark:border-red-700 dark:bg-red-950 dark:text-red-100'
        : 'border-amber-300 bg-amber-100 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100'
    }`}>
      <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" />
      {firmwareStateMessage(firmwareState)}
    </div>
  );
}
