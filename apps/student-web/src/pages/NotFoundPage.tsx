import { Link } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { Button, Card } from '../components/ui';

export function NotFoundPage() {
  return (
    <Card className="mx-auto my-auto flex w-full max-w-md flex-col items-start gap-4">
      <span className="font-mono text-xs font-medium text-slate-500">
        404 — Page not found
      </span>
      <h1 className="text-2xl font-bold tracking-tight text-slate-900">
        We couldn&apos;t find that page.
      </h1>
      <p className="text-sm leading-relaxed text-slate-600">
        Return to the PrintFlow landing page or scan your shop&apos;s QR code
        again.
      </p>
      <Link to="/">
        <Button variant="secondary" size="sm">
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Back to home
        </Button>
      </Link>
    </Card>
  );
}
