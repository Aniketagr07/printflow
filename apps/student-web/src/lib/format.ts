/**
 * Pure display formatting helpers (never used as pricing authority).
 */

export function formatPaiseToInr(paise: number): string {
  const rupees = paise / 100;
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: paise % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(rupees);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatCountdown(expiresAtIso: string, nowMs: number = Date.now()): string {
  const remainingSec = Math.max(0, Math.floor((Date.parse(expiresAtIso) - nowMs) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function safeDisplayFilename(raw: string): string {
  const cleaned = raw.split(/[\\/]/).pop() ?? 'document.pdf';
  return cleaned.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120) || 'document.pdf';
}
