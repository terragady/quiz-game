import { useEffect, useState } from 'react';

function remainingMs(endsAt: number, clockOffsetMs: number): number {
  return Math.max(0, endsAt - (Date.now() + clockOffsetMs));
}

function CountdownTimer({
  endsAt,
  serverNow,
}: {
  endsAt: number;
  serverNow?: number;
}) {
  const [clockOffsetMs] = useState(() =>
    serverNow !== undefined ? serverNow - Date.now() : 0,
  );
  const [remaining, setRemaining] = useState(() =>
    remainingMs(endsAt, clockOffsetMs),
  );

  useEffect(() => {
    const id = setInterval(
      () => setRemaining(remainingMs(endsAt, clockOffsetMs)),
      250,
    );
    return () => clearInterval(id);
  }, [endsAt, clockOffsetMs]);

  const seconds = Math.ceil(remaining / 1000);
  return (
    <div className={`countdown ${seconds <= 5 ? 'countdown--urgent' : ''}`}>
      {seconds}s
    </div>
  );
}

export function Countdown({
  endsAt,
  serverNow,
}: {
  endsAt: number | null;
  serverNow?: number;
}) {
  if (endsAt === null) {
    return null;
  }
  // A new deadline remounts the timer, so it starts from the right number.
  return <CountdownTimer key={endsAt} endsAt={endsAt} serverNow={serverNow} />;
}
