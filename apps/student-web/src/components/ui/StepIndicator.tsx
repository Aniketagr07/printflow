import { Check } from 'lucide-react';

const STEPS = ['Upload', 'Configure', 'Checkout', 'Track'] as const;

export interface StepIndicatorProps {
  currentStep: 1 | 2 | 3 | 4;
}

export function StepIndicator({ currentStep }: StepIndicatorProps) {
  return (
    <nav aria-label="Order progress" className="w-full">
      <ol className="grid grid-cols-4 gap-2">
        {STEPS.map((label, idx) => {
          const stepNumber = (idx + 1) as 1 | 2 | 3 | 4;
          const isComplete = stepNumber < currentStep;
          const isCurrent = stepNumber === currentStep;
          return (
            <li key={label} className="flex flex-col items-center gap-1.5">
              <span
                className={`flex h-7 w-7 items-center justify-center rounded-full text-xs font-semibold transition-colors ${
                  isComplete
                    ? 'bg-emerald-600 text-white'
                    : isCurrent
                      ? 'bg-indigo-600 text-white ring-4 ring-indigo-100'
                      : 'bg-slate-200 text-slate-600'
                }`}
                aria-current={isCurrent ? 'step' : undefined}
              >
                {isComplete ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : stepNumber}
              </span>
              <span
                className={`text-[11px] font-medium sm:text-xs ${
                  isCurrent ? 'text-slate-900' : isComplete ? 'text-emerald-700' : 'text-slate-500'
                }`}
              >
                {label}
              </span>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
