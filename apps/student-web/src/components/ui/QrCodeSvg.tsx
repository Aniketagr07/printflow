import { useMemo } from 'react';
import { encodeQrCode } from '../../lib/qrCode';

export interface QrCodeSvgProps {
  value: string;
  sizePx?: number;
  label?: string;
}

/** Renders a real ISO/IEC 18004 QR Code as a crisp inline SVG with 4-module quiet zone. */
export function QrCodeSvg({
  value,
  sizePx = 188,
  label = 'Collection QR Code',
}: QrCodeSvgProps) {
  const qr = useMemo(() => encodeQrCode(value), [value]);
  const quiet = 4;
  const viewSize = qr.size + quiet * 2;

  return (
    <svg
      role="img"
      aria-label={label}
      width={sizePx}
      height={sizePx}
      viewBox={`0 0 ${viewSize} ${viewSize}`}
      shapeRendering="crispEdges"
      className="mx-auto rounded-lg border border-slate-200 bg-white p-1"
    >
      <rect width={viewSize} height={viewSize} fill="#ffffff" />
      {qr.modules.map((row, r) =>
        row.map((dark, c) =>
          dark ? (
            <rect
              key={`${r}-${c}`}
              x={c + quiet}
              y={r + quiet}
              width={1}
              height={1}
              fill="#0f172a"
            />
          ) : null,
        ),
      )}
    </svg>
  );
}
