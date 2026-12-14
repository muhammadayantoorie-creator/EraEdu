import type { SyncSnapshot } from '../../services/examAnswerSync';

interface ExamSyncStatusProps {
  online: boolean;
  savingLocally: boolean;
  sync: SyncSnapshot | null;
  timeExpired: boolean;
  submitting: boolean;
  storageDurable: boolean;
  otherTabOpen: boolean;
  now: number;
  onRetry: () => void;
}

type Tone = 'ok' | 'info' | 'warn' | 'bad';

const toneClass: Record<Tone, string> = {
  ok: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  info: 'border-sky-200 bg-sky-50 text-sky-800',
  warn: 'border-amber-300 bg-amber-50 text-amber-900',
  bad: 'border-red-200 bg-red-50 text-red-800',
};

function Pill({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${toneClass[tone]}`}>
      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" />
      {children}
    </span>
  );
}

// Non-blocking connection, sync and submission indicators for the exam page.
export default function ExamSyncStatus({
  online, savingLocally, sync, timeExpired, submitting, storageDurable, otherTabOpen, now, onRetry,
}: ExamSyncStatusProps) {
  const pending = sync?.pending ?? 0;
  const retryInSeconds = sync?.nextRetryAt ? Math.max(0, Math.ceil((sync.nextRetryAt - now) / 1000)) : null;

  let answers: { tone: Tone; text: string } ;
  if (savingLocally) answers = { tone: 'info', text: 'Saving locally' };
  else if (sync?.phase === 'syncing') answers = { tone: 'info', text: `Synchronizing answers (${pending} left)` };
  else if (pending > 0 && sync?.phase === 'waiting') {
    answers = { tone: 'bad', text: `Synchronization failed · ${pending} saved on this device${retryInSeconds !== null ? ` · retrying in ${retryInSeconds}s` : ''}` };
  } else if (pending > 0) answers = { tone: 'warn', text: `${pending} ${pending === 1 ? 'answer' : 'answers'} saved on this device, waiting to sync` };
  else answers = { tone: 'ok', text: 'All answers synchronized' };

  const submission = sync?.submission === 'confirmed'
    ? { tone: 'ok' as Tone, text: 'Submission confirmed' }
    : submitting || sync?.submission === 'pending'
      ? { tone: 'warn' as Tone, text: 'Submission pending' }
      : null;

  return (
    <div className="mt-3 flex flex-wrap items-center gap-2" role="status" aria-live="polite">
      <Pill tone={online ? 'ok' : 'bad'}>{online ? 'Connected' : 'Connection lost'}</Pill>
      <Pill tone={answers.tone}>{answers.text}</Pill>
      {timeExpired && <Pill tone="bad">Exam time expired</Pill>}
      {submission && <Pill tone={submission.tone}>{submission.text}</Pill>}
      {otherTabOpen && <Pill tone="warn">Also open in another tab — answers stay in sync; the timer cannot be extended</Pill>}
      {!storageDurable && <Pill tone="warn">This browser cannot keep answers through a refresh; stay on this page</Pill>}
      {pending > 0 && online && sync?.phase !== 'syncing' && (
        <button type="button" onClick={onRetry} className="text-xs font-medium text-primary-700 underline focus-visible:ring-2">
          Sync now
        </button>
      )}
    </div>
  );
}
