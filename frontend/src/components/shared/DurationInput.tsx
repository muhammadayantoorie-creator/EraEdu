import { useId } from 'react';

type Unit = 'hours' | 'minutes' | 'seconds';

interface DurationInputProps {
  /** Total duration in the base unit (seconds or minutes, see `baseUnit`). */
  value: number;
  onChange: (value: number) => void;
  /** 'seconds': shows minutes + seconds. 'minutes': shows hours + minutes. */
  baseUnit: 'seconds' | 'minutes';
  label: string;
  /** Hide the label visually but keep it for screen readers. */
  hideLabel?: boolean;
  compact?: boolean;
}

// Splits a duration into two editable boxes (min + sec, or h + min) so a
// teacher can type any time instead of converting everything to one unit.
export default function DurationInput({ value, onChange, baseUnit, label, hideLabel, compact }: DurationInputProps) {
  const id = useId();
  const safe = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  const [bigUnit, smallUnit]: [Unit, Unit] = baseUnit === 'seconds' ? ['minutes', 'seconds'] : ['hours', 'minutes'];
  const big = Math.floor(safe / 60);
  const small = safe % 60;
  const update = (nextBig: number, nextSmall: number) => {
    const b = Number.isFinite(nextBig) && nextBig > 0 ? Math.floor(nextBig) : 0;
    const s = Number.isFinite(nextSmall) && nextSmall > 0 ? Math.min(59, Math.floor(nextSmall)) : 0;
    onChange(b * 60 + s);
  };
  const boxClass = compact
    ? 'w-12 text-sm border-none focus:ring-0 p-0 text-right'
    : 'w-16 rounded-lg border border-gray-300 px-2 py-2 text-sm focus:border-primary-500 focus:ring-primary-500';
  const unitClass = compact ? 'text-[10px] font-bold text-gray-400 uppercase' : 'text-sm text-gray-600';
  const shortName = (unit: Unit) => (unit === 'hours' ? 'h' : unit === 'minutes' ? 'min' : 'sec');

  return (
    <div role="group" aria-labelledby={`${id}-label`} className="flex items-center gap-1.5">
      <span id={`${id}-label`} className={hideLabel ? 'sr-only' : 'text-sm font-medium text-gray-700 mr-1'}>{label}</span>
      <input
        type="number"
        inputMode="numeric"
        min={0}
        step={1}
        value={big}
        onChange={(e) => update(parseInt(e.target.value, 10), small)}
        aria-label={`${label}: ${bigUnit}`}
        className={boxClass}
      />
      <span className={unitClass} aria-hidden="true">{shortName(bigUnit)}</span>
      <input
        type="number"
        inputMode="numeric"
        min={0}
        max={59}
        step={1}
        value={small}
        onChange={(e) => update(big, parseInt(e.target.value, 10))}
        aria-label={`${label}: ${smallUnit}`}
        className={boxClass}
      />
      <span className={unitClass} aria-hidden="true">{shortName(smallUnit)}</span>
    </div>
  );
}
