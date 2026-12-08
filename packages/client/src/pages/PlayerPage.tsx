import {
  BENIGN_ANSWER_ERRORS,
  MAX_NICKNAME_LENGTH,
  categoryIcon,
} from '@quiz/shared';
import type {
  AnswerResult,
  GamePhase,
  JoinAck,
  PlayerStats,
  PublicGameState,
} from '@quiz/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SubmitEvent } from 'react';
import { useSearchParams } from 'react-router-dom';

import { AnswerButton } from '../components/AnswerButton.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { Countdown } from '../components/Countdown.js';
import { OverflowMenu } from '../components/OverflowMenu.js';
import { ReactionBar } from '../components/ReactionBar.js';
import { SHOW_STREAK_FROM } from '../components/StreakBadge.js';
import { BUZZ, buzz } from '../haptics.js';
import { useWakeLock } from '../hooks/useWakeLock.js';
import { readNickname, writeNickname } from '../nicknameCookie.js';
import { clearSession, readSession, writeSession } from '../playerSession.js';
import { useSocket } from '../SocketContext.js';

const BENIGN_ANSWER_ERROR_SET = new Set<string>(BENIGN_ANSWER_ERRORS);

// Reactions are offered between questions, never while answering.
const REACTION_PHASES = new Set<GamePhase>([
  'lobby',
  'reveal',
  'leaderboard',
  'ended',
]);

function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: 'good' | 'bad';
}) {
  return (
    <div className={`stat ${tone ? `stat--${tone}` : ''}`}>
      <dt className="stat__value">{value}</dt>
      <dd className="stat__label">{label}</dd>
    </div>
  );
}

function formatSeconds(ms: number | null): string {
  if (ms === null) {
    return '—';
  }
  return `${(ms / 1000).toFixed(1)}s`;
}

function StatsPanel({ stats }: { stats: PlayerStats }) {
  return (
    <dl className="stats-grid">
      <Stat label="Correct" value={String(stats.correct)} tone="good" />
      <Stat label="Incorrect" value={String(stats.incorrect)} tone="bad" />
      <Stat label="No answer" value={String(stats.unanswered)} />
      <Stat label="Avg. reply" value={formatSeconds(stats.averageResponseMs)} />
      <Stat
        label="Fastest correct"
        value={formatSeconds(stats.fastestCorrectMs)}
      />
      <Stat label="Best streak" value={String(stats.bestStreak)} />
    </dl>
  );
}

function ordinal(rank: number): string {
  const rem100 = rank % 100;
  if (rem100 >= 11 && rem100 <= 13) {
    return `${rank}th`;
  }
  switch (rank % 10) {
    case 1:
      return `${rank}st`;
    case 2:
      return `${rank}nd`;
    case 3:
      return `${rank}rd`;
    default:
      return `${rank}th`;
  }
}

function placeEmoji(rank: number): string {
  switch (rank) {
    case 1:
      return '🥇';
    case 2:
      return '🥈';
    case 3:
      return '🥉';
    default:
      return '🎉';
  }
}

function formatPoints(points: number): string {
  return points < 0 ? `−${-points}` : `+${points}`;
}

function RevealFeedback({ result }: { result: AnswerResult | null }) {
  if (!result) {
    return <p className="center-text">Checking answers…</p>;
  }
  return (
    <div
      className={`stack feedback ${
        result.correct ? 'feedback--correct' : 'feedback--wrong'
      }`}
    >
      <h1>{result.correct ? 'Correct!' : 'Not quite'}</h1>
      <p className="feedback__points">{formatPoints(result.pointsAwarded)}</p>
      {result.streak >= SHOW_STREAK_FROM && (
        <p className="feedback__streak">🔥 {result.streak} in a row!</p>
      )}
      <p className="muted">
        Total {result.totalScore} · Rank {result.rank}
      </p>
    </div>
  );
}

function PlayerBody({
  state,
  playerId,
  selectedIndex,
  locked,
  result,
  onAnswer,
}: {
  state: PublicGameState | null;
  playerId: string;
  selectedIndex: number | null;
  locked: boolean;
  result: AnswerResult | null;
  onAnswer: (index: number) => void;
}) {
  if (!state) {
    return <p className="center-text">Joining…</p>;
  }

  switch (state.phase) {
    case 'lobby':
      return (
        <div className="stack">
          <h1>You&apos;re in!</h1>
          <p className="muted">Waiting for the host to start the quiz…</p>
          <p className="chip">{state.playerCount} players joined</p>
        </div>
      );

    case 'countdown':
      return (
        <div className="stack feedback">
          <h1>Get ready!</h1>
          <Countdown endsAt={state.endsAt} serverNow={state.serverNow} />
          <p className="muted">The first question is coming up…</p>
        </div>
      );

    case 'intro': {
      const upcoming = state.upcoming;
      if (!upcoming) {
        return <p className="center-text">Get ready…</p>;
      }
      return (
        <div className="stack feedback">
          <p className="muted">
            Question {upcoming.number} of {upcoming.total}
          </p>
          <p className="intro-card" key={upcoming.number}>
            <span className="intro-card__icon" aria-hidden="true">
              {categoryIcon(upcoming.category)}
            </span>
            {upcoming.category}
          </p>
        </div>
      );
    }

    case 'question': {
      const question = state.currentQuestion;
      if (!question) {
        return <p className="center-text">Get ready…</p>;
      }
      return (
        <div className="stack">
          <div className="question-meta">
            <span className="chip chip--category">
              {categoryIcon(question.category)} {question.category}
            </span>
            <span className="muted">
              Question {question.number} of {question.total}
            </span>
          </div>
          {locked ? (
            <p className="center-text">Answer locked in — sit tight!</p>
          ) : (
            <p className="center-text">
              {question.melody
                ? 'Listen to the main screen and name the tune'
                : 'Tap your answer'}
            </p>
          )}
          <div
            className={
              question.options.length <= 2
                ? 'answer-grid answer-grid--single'
                : 'answer-grid'
            }
          >
            {question.options.map((option, index) => (
              <AnswerButton
                key={index}
                index={index}
                label={option}
                disabled={locked}
                selected={selectedIndex === index}
                onSelect={() => onAnswer(index)}
                hideLetter
              />
            ))}
          </div>
        </div>
      );
    }

    case 'reveal':
      return <RevealFeedback result={result} />;

    case 'leaderboard': {
      const me = state.leaderboard.find((row) => row.playerId === playerId);
      return (
        <div className="stack feedback">
          <h1>Standings</h1>
          {me ? (
            <>
              <p className="feedback__points">{me.score}</p>
              <p className="muted">
                Rank {me.rank} of {state.leaderboard.length}
              </p>
            </>
          ) : (
            <p className="muted">Waiting for scores…</p>
          )}
        </div>
      );
    }

    case 'ended': {
      const me = state.leaderboard.find((row) => row.playerId === playerId);
      if (!me) {
        return (
          <div className="stack feedback">
            <h1>Game over</h1>
            <p className="muted">Thanks for playing!</p>
          </div>
        );
      }
      return (
        <div className="stack feedback">
          <h1>Game over</h1>
          <p className="place-badge">
            {placeEmoji(me.rank)} {ordinal(me.rank)} place
          </p>
          <p className="muted">out of {state.leaderboard.length} players</p>
          <p className="feedback__points">{me.score}</p>
          <p className="muted">points</p>
          {me.stats && <StatsPanel stats={me.stats} />}
        </div>
      );
    }

    default:
      return null;
  }
}

export function PlayerPage() {
  const socket = useSocket();
  const [searchParams, setSearchParams] = useSearchParams();

  const [stored] = useState(readSession);
  // A stored session wins so a refresh keeps you in your game. The URL code
  // only prefills the join form.
  const urlCode = (searchParams.get('code') ?? '').toUpperCase();
  const rejoinSession = stored
    ? { code: stored.code, playerId: stored.playerId }
    : null;

  // Not the stored code: it would linger in the field after its game is gone.
  const [code, setCode] = useState(urlCode);
  const [nickname, setNickname] = useState(
    stored?.nickname ?? readNickname() ?? '',
  );
  const [playerId, setPlayerId] = useState<string | null>(null);
  const [state, setState] = useState<PublicGameState | null>(null);
  const [answer, setAnswer] = useState<{
    questionId: string;
    index: number;
  } | null>(null);
  const [result, setResult] = useState<AnswerResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rejoining, setRejoining] = useState(Boolean(rejoinSession));
  const [confirmLeaveOpen, setConfirmLeaveOpen] = useState(false);

  const currentQuestionId = state?.currentQuestion?.id ?? null;
  const selectedIndex =
    answer && answer.questionId === currentQuestionId ? answer.index : null;
  const me = state?.players.find((p) => p.id === playerId);
  const alreadyAnswered = selectedIndex !== null || Boolean(me?.hasAnswered);
  const phase = state?.phase;
  useWakeLock(playerId !== null && phase !== 'ended');

  useEffect(() => {
    if (phase === 'question') {
      buzz(BUZZ.questionOpen);
    }
  }, [phase, currentQuestionId]);

  const shownResult =
    result && result.questionId === currentQuestionId ? result : null;

  const sessionRef = useRef<{ code: string; playerId: string } | null>(
    rejoinSession,
  );
  const rejoinInFlightRef = useRef(false);

  // Attached unconditionally so events sent immediately after a playerRejoin
  // ack (such as answerResult during reveal) aren't missed before re-render.
  useEffect(() => {
    const onState = (next: PublicGameState) => {
      if (!sessionRef.current) {
        return;
      }
      setState((prev) => {
        if (prev && prev.phase !== next.phase) {
          setError(null);
        }
        return next;
      });
      if (next.phase === 'ended') {
        clearSession();
      } else {
        // Save the seat again after "Play again". Not only in the lobby: a
        // phone that was asleep may first see the new round mid-question.
        const session = sessionRef.current;
        const player = next.players.find((p) => p.id === session.playerId);
        if (player) {
          writeSession({ ...session, nickname: player.nickname });
        }
      }
      if (next.phase === 'ended' || next.phase === 'lobby') {
        // Forget the last answer so a repeated question in the next round
        // doesn't show as already answered.
        setAnswer(null);
        setResult(null);
      }
    };
    const onAnswerResult = (next: AnswerResult) => {
      if (!sessionRef.current) {
        return;
      }
      setResult(next);
      buzz(next.correct ? BUZZ.correct : BUZZ.wrong);
    };
    const onError = (message: string) => {
      if (!sessionRef.current || BENIGN_ANSWER_ERROR_SET.has(message)) {
        return;
      }
      setError(message);
    };

    socket.on('gameState', onState);
    socket.on('answerResult', onAnswerResult);
    socket.on('errorMessage', onError);

    return () => {
      socket.off('gameState', onState);
      socket.off('answerResult', onAnswerResult);
      socket.off('errorMessage', onError);
    };
  }, [socket]);

  // Keep the URL's code in sync with the game you are actually in, so a stale
  // code left over from an earlier QR scan never lingers in the address bar.
  const syncUrlCode = useCallback(
    (nextCode: string) => {
      setSearchParams(
        (params) => {
          if (params.get('code') === nextCode) {
            return params;
          }
          params.set('code', nextCode);
          return params;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const attemptRejoin = useCallback(
    (rejoinCode: string, rejoinPlayerId: string) => {
      rejoinInFlightRef.current = true;
      socket.emit(
        'playerRejoin',
        { code: rejoinCode, playerId: rejoinPlayerId },
        (ack: JoinAck) => {
          rejoinInFlightRef.current = false;
          if (ack.ok) {
            sessionRef.current = { code: rejoinCode, playerId: ack.playerId };
            setPlayerId(ack.playerId);
            setState(ack.state);
            syncUrlCode(rejoinCode);
          } else {
            clearSession();
            sessionRef.current = null;
          }
          setRejoining(false);
        },
      );
    },
    [socket, syncUrlCode],
  );

  useEffect(() => {
    const session = sessionRef.current;
    if (session) {
      attemptRejoin(session.code, session.playerId);
    }
  }, [attemptRejoin]);

  useEffect(() => {
    const onConnect = () => {
      const session = sessionRef.current;
      if (session && !rejoinInFlightRef.current) {
        attemptRejoin(session.code, session.playerId);
      }
    };
    const onDisconnect = () => {
      rejoinInFlightRef.current = false;
    };
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
    };
  }, [socket, attemptRejoin]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !socket.connected) {
        socket.connect();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [socket]);

  const handleJoin = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    const trimmedCode = code.trim().toUpperCase();
    const trimmedNickname = nickname.trim();
    if (!trimmedCode || !trimmedNickname) {
      setError('Enter a game code and a nickname.');
      return;
    }
    socket.emit(
      'playerJoin',
      { code: trimmedCode, nickname: trimmedNickname },
      (ack: JoinAck) => {
        if (ack.ok) {
          sessionRef.current = { code: trimmedCode, playerId: ack.playerId };
          writeSession({
            code: trimmedCode,
            playerId: ack.playerId,
            nickname: trimmedNickname,
          });
          writeNickname(trimmedNickname);
          setPlayerId(ack.playerId);
          setState(ack.state);
          syncUrlCode(trimmedCode);
        } else {
          setError(ack.error);
        }
      },
    );
  };

  const leaveGame = useCallback(() => {
    socket.emit('playerLeave');
    clearSession();
    sessionRef.current = null;
    rejoinInFlightRef.current = false;
    setConfirmLeaveOpen(false);
    setPlayerId(null);
    setState(null);
    setAnswer(null);
    setResult(null);
    setError(null);
    setRejoining(false);
  }, [socket]);

  const handleAnswer = (index: number) => {
    const question = state?.currentQuestion;
    if (state?.phase !== 'question' || !question || alreadyAnswered) {
      return;
    }
    setAnswer({ questionId: question.id, index });
    socket.emit('submitAnswer', { optionIndex: index });
  };

  if (!playerId && rejoining) {
    return (
      <main className="screen screen--center">
        <p className="center-text">Reconnecting…</p>
      </main>
    );
  }

  if (!playerId) {
    return (
      <main className="screen screen--center">
        <form className="card" onSubmit={handleJoin}>
          <h1>Join the quiz</h1>
          {error && <div className="error-banner">{error}</div>}
          <div className="field">
            <label htmlFor="code">Game code</label>
            <input
              id="code"
              className="input"
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              autoCapitalize="characters"
              autoComplete="off"
              placeholder="ABCD"
            />
          </div>
          <div className="field">
            <label htmlFor="nickname">Nickname</label>
            <input
              id="nickname"
              className="input"
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              maxLength={MAX_NICKNAME_LENGTH}
              autoComplete="off"
              placeholder="Your name"
            />
          </div>
          <button type="submit" className="btn btn--primary btn--block">
            Join
          </button>
        </form>
      </main>
    );
  }

  return (
    <main className="screen">
      <div className="player-topbar">
        <OverflowMenu label="Game options">
          {(close) => (
            <button
              type="button"
              role="menuitem"
              className="overflow-menu__item"
              onClick={() => {
                close();
                setConfirmLeaveOpen(true);
              }}
            >
              Leave game
            </button>
          )}
        </OverflowMenu>
      </div>
      {error && <div className="error-banner">{error}</div>}
      <PlayerBody
        state={state}
        playerId={playerId}
        selectedIndex={selectedIndex}
        locked={alreadyAnswered}
        result={shownResult}
        onAnswer={handleAnswer}
      />
      {state && REACTION_PHASES.has(state.phase) && <ReactionBar />}
      <ConfirmDialog
        open={confirmLeaveOpen}
        title="Leave this game?"
        message="You'll lose your spot and your score."
        confirmLabel="Leave game"
        cancelLabel="Stay"
        onConfirm={leaveGame}
        onCancel={() => setConfirmLeaveOpen(false)}
      />
    </main>
  );
}
