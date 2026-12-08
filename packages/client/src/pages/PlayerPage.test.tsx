import type { PublicGameState } from '@quiz/shared';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { describe, it, expect, beforeEach } from 'vitest';

import { SocketProvider } from '../SocketContext.js';
import { FakeSocket } from '../test/fakeSocket.js';
import { PlayerPage } from './PlayerPage.js';

function baseState(overrides: Partial<PublicGameState> = {}): PublicGameState {
  return {
    code: 'WXYZ',
    phase: 'lobby',
    settings: {
      questionCount: 3,
      secondsPerQuestion: 20,
      categories: [],
      difficulty: null,
      autoAdvance: false,
      revealSeconds: 5,
      leaderboardSeconds: 8,
      categoryIntro: false,
      showVoters: true,
      wrongAnswerPenalty: false,
      musicQuestions: false,
    },
    players: [],
    currentQuestion: null,
    revealedCorrectIndex: null,
    endsAt: null,
    answeredCount: 0,
    playerCount: 1,
    upcoming: null,
    optionCounts: null,
    optionVoters: null,
    leaderboard: [],
    ...overrides,
  };
}

function questionState(
  options: string[],
  id = 'q1',
  number = 1,
): PublicGameState {
  return baseState({
    phase: 'question',
    currentQuestion: {
      id,
      number,
      total: 3,
      category: 'Science',
      difficulty: 'easy',
      text: 'What is the answer?',
      options,
    },
    endsAt: Date.now() + 20_000,
  });
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-search">{location.search}</div>;
}

function currentSearch(): string {
  return screen.getByTestId('location-search').textContent ?? '';
}

function renderPlayer(fake: FakeSocket, entry = '/play') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <SocketProvider socket={fake.asSocket()}>
        <PlayerPage />
        <LocationProbe />
      </SocketProvider>
    </MemoryRouter>,
  );
}

function clearNicknameCookie() {
  document.cookie = 'quiz.nickname=; max-age=0; path=/';
}

function answerButtons(): HTMLElement[] {
  return screen
    .getAllByRole('button')
    .filter((button) => button.classList.contains('answer'));
}

describe('PlayerPage join flow', () => {
  let fake: FakeSocket;

  beforeEach(() => {
    localStorage.clear();
    clearNicknameCookie();
    fake = new FakeSocket();
  });

  it('prefills the code from the URL and joins successfully', async () => {
    fake.respondToAck('playerJoin', () => ({
      ok: true,
      playerId: 'p1',
      state: baseState(),
    }));
    renderPlayer(fake, '/play?code=wxyz');

    const codeInput = screen.getByLabelText<HTMLInputElement>('Game code');
    expect(codeInput.value).toBe('WXYZ');

    await userEvent.type(screen.getByLabelText('Nickname'), 'Alice');
    await userEvent.click(screen.getByRole('button', { name: 'Join' }));

    expect(fake.emittedArgs('playerJoin')[0]?.[0]).toEqual({
      code: 'WXYZ',
      nickname: 'Alice',
    });
    expect(await screen.findByText(/You're in/i)).toBeInTheDocument();
  });

  it('syncs the URL code to the game actually joined, replacing a stale one', async () => {
    fake.respondToAck('playerJoin', () => ({
      ok: true,
      playerId: 'p1',
      state: baseState(),
    }));
    // Arrive with a stale code left over from an earlier scan.
    renderPlayer(fake, '/play?code=OLDD');

    const codeInput = screen.getByLabelText<HTMLInputElement>('Game code');
    await userEvent.clear(codeInput);
    await userEvent.type(codeInput, 'newg');
    await userEvent.type(screen.getByLabelText('Nickname'), 'Alice');
    await userEvent.click(screen.getByRole('button', { name: 'Join' }));

    expect(await screen.findByText(/You're in/i)).toBeInTheDocument();
    expect(currentSearch()).toBe('?code=NEWG');
  });

  it('shows an error when the join is rejected', async () => {
    fake.respondToAck('playerJoin', () => ({
      ok: false,
      error: 'Game not found.',
    }));
    renderPlayer(fake, '/play?code=ZZZZ');

    await userEvent.type(screen.getByLabelText('Nickname'), 'Bob');
    await userEvent.click(screen.getByRole('button', { name: 'Join' }));

    expect(await screen.findByText('Game not found.')).toBeInTheDocument();
  });

  it('requires a nickname before joining', async () => {
    renderPlayer(fake, '/play?code=WXYZ');
    await userEvent.click(screen.getByRole('button', { name: 'Join' }));
    expect(
      screen.getByText(/Enter a game code and a nickname/i),
    ).toBeInTheDocument();
    expect(fake.emittedArgs('playerJoin')).toHaveLength(0);
  });
});

describe('PlayerPage answering', () => {
  let fake: FakeSocket;

  beforeEach(async () => {
    localStorage.clear();
    fake = new FakeSocket();
    fake.respondToAck('playerJoin', () => ({
      ok: true,
      playerId: 'p1',
      state: baseState(),
    }));
    renderPlayer(fake, '/play?code=WXYZ');
    await userEvent.type(screen.getByLabelText('Nickname'), 'Alice');
    await userEvent.click(screen.getByRole('button', { name: 'Join' }));
    await screen.findByText(/You're in/i);
  });

  it('renders one button per option for a four-option question', async () => {
    act(() =>
      fake.serverEmit('gameState', questionState(['A', 'B', 'C', 'D'])),
    );
    await waitFor(() => expect(answerButtons()).toHaveLength(4));
  });

  it('shows the question category as a chip', async () => {
    act(() =>
      fake.serverEmit('gameState', questionState(['A', 'B', 'C', 'D'])),
    );
    expect(await screen.findByText(/Science/)).toBeInTheDocument();
  });

  it('renders two buttons for a true/false question', async () => {
    act(() => fake.serverEmit('gameState', questionState(['True', 'False'])));
    await waitFor(() => expect(answerButtons()).toHaveLength(2));
  });

  it('locks the buttons after an answer is submitted', async () => {
    act(() =>
      fake.serverEmit('gameState', questionState(['A', 'B', 'C', 'D'])),
    );
    const first = await screen.findByRole('button', { name: /A/ });
    await userEvent.click(first);

    expect(fake.emittedArgs('submitAnswer')[0]?.[0]).toEqual({
      optionIndex: 0,
    });
    for (const button of answerButtons()) {
      expect(button).toBeDisabled();
    }
  });

  it('unlocks answering on a new question even without a questionStarted event', async () => {
    act(() =>
      fake.serverEmit('gameState', questionState(['A', 'B', 'C', 'D'], 'q1')),
    );
    await userEvent.click(await screen.findByRole('button', { name: /A/ }));
    for (const button of answerButtons()) {
      expect(button).toBeDisabled();
    }

    act(() =>
      fake.serverEmit(
        'gameState',
        questionState(['A', 'B', 'C', 'D'], 'q2', 2),
      ),
    );

    await waitFor(() => expect(answerButtons()[0]).not.toBeDisabled());
    const buttons = answerButtons();
    for (const button of buttons) {
      expect(button).not.toBeDisabled();
    }

    await userEvent.click(buttons[1]);
    expect(fake.emittedArgs('submitAnswer').at(-1)?.[0]).toEqual({
      optionIndex: 1,
    });
  });

  it('leaves the game via the menu and confirmation, then returns to the join form', async () => {
    // Leave is tucked behind a menu and guarded by a confirmation dialog.
    expect(
      screen.queryByRole('menuitem', { name: 'Leave game' }),
    ).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Game options' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Leave game' }));

    // Nothing happens until the dialog is confirmed.
    expect(fake.emittedArgs('playerLeave')).toHaveLength(0);

    await userEvent.click(screen.getByRole('button', { name: 'Leave game' }));

    expect(fake.emittedArgs('playerLeave')).toHaveLength(1);
    expect(localStorage.getItem('quiz.playerSession')).toBeNull();
    expect(
      await screen.findByRole('button', { name: 'Join' }),
    ).toBeInTheDocument();
  });

  it('does not leave the game when the confirmation is cancelled', async () => {
    await userEvent.click(screen.getByRole('button', { name: 'Game options' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Leave game' }));
    await userEvent.click(screen.getByRole('button', { name: 'Stay' }));

    expect(fake.emittedArgs('playerLeave')).toHaveLength(0);
    expect(localStorage.getItem('quiz.playerSession')).not.toBeNull();
    expect(screen.getByText(/You're in/i)).toBeInTheDocument();
  });

  it('does not show a banner for a benign answer rejection', async () => {
    act(() =>
      fake.serverEmit('gameState', questionState(['A', 'B', 'C', 'D'])),
    );
    act(() =>
      fake.serverEmit('errorMessage', 'Not accepting answers right now.'),
    );

    expect(
      screen.queryByText('Not accepting answers right now.'),
    ).not.toBeInTheDocument();
  });

  it('clears a lingering error banner when the phase changes', async () => {
    act(() => fake.serverEmit('errorMessage', 'You are not in a game.'));
    expect(
      await screen.findByText('You are not in a game.'),
    ).toBeInTheDocument();

    act(() =>
      fake.serverEmit('gameState', questionState(['A', 'B', 'C', 'D'])),
    );

    await waitFor(() =>
      expect(
        screen.queryByText('You are not in a game.'),
      ).not.toBeInTheDocument(),
    );
  });

  it('shows a get-ready countdown before the first question', async () => {
    act(() =>
      fake.serverEmit(
        'gameState',
        baseState({ phase: 'countdown', endsAt: Date.now() + 5_000 }),
      ),
    );

    expect(await screen.findByText(/Get ready/i)).toBeInTheDocument();
  });

  it('celebrates a streak of three correct answers on the reveal', async () => {
    const revealState = (): PublicGameState => ({
      ...questionState(['A', 'B', 'C', 'D']),
      phase: 'reveal',
      endsAt: null,
      revealedCorrectIndex: 0,
    });
    act(() => fake.serverEmit('gameState', revealState()));
    act(() =>
      fake.serverEmit('answerResult', {
        questionId: 'q1',
        correct: true,
        correctIndex: 0,
        selectedIndex: 0,
        pointsAwarded: 800,
        totalScore: 2400,
        rank: 1,
        streak: 3,
      }),
    );

    expect(await screen.findByText('🔥 3 in a row!')).toBeInTheDocument();
  });

  it('shows the upcoming category during the intro', async () => {
    act(() =>
      fake.serverEmit(
        'gameState',
        baseState({
          phase: 'intro',
          endsAt: Date.now() + 2000,
          upcoming: { category: 'Geography', number: 1, total: 5 },
        }),
      ),
    );

    expect(await screen.findByText('Geography')).toBeInTheDocument();
    expect(screen.getByText('Question 1 of 5')).toBeInTheDocument();
  });

  it('shows points lost to the wrong-answer penalty', async () => {
    act(() =>
      fake.serverEmit('gameState', {
        ...questionState(['A', 'B', 'C', 'D']),
        phase: 'reveal',
        endsAt: null,
        revealedCorrectIndex: 0,
      }),
    );
    act(() =>
      fake.serverEmit('answerResult', {
        questionId: 'q1',
        correct: false,
        correctIndex: 0,
        selectedIndex: 1,
        pointsAwarded: -250,
        totalScore: 550,
        rank: 2,
        streak: 0,
      }),
    );

    expect(await screen.findByText('−250')).toBeInTheDocument();
  });

  it('sends a reaction between questions but not while answering', async () => {
    const user = userEvent.setup();
    act(() =>
      fake.serverEmit('gameState', questionState(['A', 'B', 'C', 'D'])),
    );
    expect(screen.queryByRole('group', { name: 'Send a reaction' })).toBeNull();

    act(() =>
      fake.serverEmit('gameState', {
        ...questionState(['A', 'B', 'C', 'D']),
        phase: 'leaderboard',
        currentQuestion: null,
      }),
    );
    await user.click(await screen.findByRole('button', { name: '🎉' }));
    expect(fake.emittedArgs('sendReaction')).toEqual([['🎉']]);
  });

  it('shows placement and stats when the game ends', async () => {
    act(() =>
      fake.serverEmit(
        'gameState',
        baseState({
          phase: 'ended',
          leaderboard: [
            {
              playerId: 'p1',
              nickname: 'Alice',
              score: 2400,
              rank: 1,
              lastPoints: 0,
              streak: 0,
              stats: {
                correct: 3,
                incorrect: 1,
                unanswered: 1,
                averageResponseMs: 4200,
                fastestCorrectMs: 1500,
                bestStreak: 3,
              },
            },
          ],
        }),
      ),
    );

    expect(await screen.findByText(/1st place/i)).toBeInTheDocument();
    expect(screen.getByText('2400')).toBeInTheDocument();
    expect(screen.getByText('Correct')).toBeInTheDocument();
    expect(screen.getByText('4.2s')).toBeInTheDocument();
    expect(screen.getByText('1.5s')).toBeInTheDocument();
  });

  it('returns to the lobby and saves the seat again when the host plays again', async () => {
    act(() => fake.serverEmit('gameState', baseState({ phase: 'ended' })));
    expect(await screen.findByText(/Game over/i)).toBeInTheDocument();
    expect(localStorage.getItem('quiz.playerSession')).toBeNull();

    act(() =>
      fake.serverEmit(
        'gameState',
        baseState({
          phase: 'lobby',
          players: [
            {
              id: 'p1',
              nickname: 'Alice',
              score: 0,
              connected: true,
              hasAnswered: false,
            },
          ],
        }),
      ),
    );

    expect(await screen.findByText(/You're in/i)).toBeInTheDocument();
    expect(
      JSON.parse(localStorage.getItem('quiz.playerSession') ?? 'null'),
    ).toEqual({
      code: 'WXYZ',
      playerId: 'p1',
      nickname: 'Alice',
    });
  });

  it('saves the seat again when it first hears of the next round mid-countdown', async () => {
    act(() => fake.serverEmit('gameState', baseState({ phase: 'ended' })));
    expect(await screen.findByText(/Game over/i)).toBeInTheDocument();

    act(() =>
      fake.serverEmit(
        'gameState',
        baseState({
          phase: 'countdown',
          endsAt: Date.now() + 5_000,
          players: [
            {
              id: 'p1',
              nickname: 'Alice',
              score: 0,
              connected: true,
              hasAnswered: false,
            },
          ],
        }),
      ),
    );

    expect(await screen.findByText(/Get ready/i)).toBeInTheDocument();
    expect(
      JSON.parse(localStorage.getItem('quiz.playerSession') ?? 'null'),
    ).toEqual({
      code: 'WXYZ',
      playerId: 'p1',
      nickname: 'Alice',
    });
  });
});

describe('PlayerPage reconnection', () => {
  let fake: FakeSocket;

  beforeEach(() => {
    localStorage.clear();
    fake = new FakeSocket();
  });

  it('auto-rejoins from a stored session on mount, skipping the form', async () => {
    localStorage.setItem(
      'quiz.playerSession',
      JSON.stringify({ code: 'WXYZ', playerId: 'p1', nickname: 'Alice' }),
    );
    fake.respondToAck('playerRejoin', () => ({
      ok: true,
      playerId: 'p1',
      state: baseState({ playerCount: 1 }),
    }));

    renderPlayer(fake, '/play');

    expect(await screen.findByText(/You're in/i)).toBeInTheDocument();
    expect(fake.emittedArgs('playerRejoin')[0]?.[0]).toEqual({
      code: 'WXYZ',
      playerId: 'p1',
    });
  });

  it('rejoins the stored session even when the URL points at a different game', async () => {
    localStorage.setItem(
      'quiz.playerSession',
      JSON.stringify({ code: 'WXYZ', playerId: 'p1', nickname: 'Alice' }),
    );
    fake.respondToAck('playerRejoin', () => ({
      ok: true,
      playerId: 'p1',
      state: baseState({ playerCount: 1 }),
    }));

    renderPlayer(fake, '/play?code=NEWW');

    expect(await screen.findByText(/You're in/i)).toBeInTheDocument();
    expect(fake.emittedArgs('playerRejoin')[0]?.[0]).toEqual({
      code: 'WXYZ',
      playerId: 'p1',
    });
  });

  it('falls back to the join form prefilled with the URL code when the stored session cannot be rejoined', async () => {
    localStorage.setItem(
      'quiz.playerSession',
      JSON.stringify({ code: 'WXYZ', playerId: 'p1', nickname: 'Alice' }),
    );
    fake.respondToAck('playerRejoin', () => ({
      ok: false,
      error: 'Your game session has expired.',
    }));

    renderPlayer(fake, '/play?code=NEWW');

    const codeInput =
      await screen.findByLabelText<HTMLInputElement>('Game code');
    expect(codeInput.value).toBe('NEWW');
  });

  it('falls back to the join form when the stored session has expired', async () => {
    localStorage.setItem(
      'quiz.playerSession',
      JSON.stringify({ code: 'WXYZ', playerId: 'gone', nickname: 'Alice' }),
    );
    fake.respondToAck('playerRejoin', () => ({
      ok: false,
      error: 'Your game session has expired.',
    }));

    renderPlayer(fake, '/play');

    expect(await screen.findByRole('button', { name: 'Join' })).toBeVisible();
    expect(localStorage.getItem('quiz.playerSession')).toBeNull();
    // The dead game's code must not linger in the join form.
    expect(screen.getByLabelText<HTMLInputElement>('Game code').value).toBe('');
  });

  it('re-attaches by emitting playerRejoin when the socket reconnects', async () => {
    fake.respondToAck('playerJoin', () => ({
      ok: true,
      playerId: 'p1',
      state: baseState(),
    }));
    fake.respondToAck('playerRejoin', () => ({
      ok: true,
      playerId: 'p1',
      state: baseState(),
    }));

    renderPlayer(fake, '/play?code=WXYZ');
    await userEvent.type(screen.getByLabelText('Nickname'), 'Alice');
    await userEvent.click(screen.getByRole('button', { name: 'Join' }));
    await screen.findByText(/You're in/i);

    act(() => fake.serverEmit('connect'));

    expect(fake.emittedArgs('playerRejoin')[0]?.[0]).toEqual({
      code: 'WXYZ',
      playerId: 'p1',
    });
  });

  it('reconnects and rejoins when the tab becomes visible after a drop', async () => {
    fake.respondToAck('playerJoin', () => ({
      ok: true,
      playerId: 'p1',
      state: baseState(),
    }));
    fake.respondToAck('playerRejoin', () => ({
      ok: true,
      playerId: 'p1',
      state: baseState(),
    }));

    renderPlayer(fake, '/play?code=WXYZ');
    await userEvent.type(screen.getByLabelText('Nickname'), 'Alice');
    await userEvent.click(screen.getByRole('button', { name: 'Join' }));
    await screen.findByText(/You're in/i);

    fake.connected = false;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(fake.connected).toBe(true);
    expect(fake.emittedArgs('playerRejoin')[0]?.[0]).toEqual({
      code: 'WXYZ',
      playerId: 'p1',
    });
  });

  it('does not reconnect on visibility when the socket is still connected', async () => {
    fake.respondToAck('playerJoin', () => ({
      ok: true,
      playerId: 'p1',
      state: baseState(),
    }));

    renderPlayer(fake, '/play?code=WXYZ');
    await userEvent.type(screen.getByLabelText('Nickname'), 'Alice');
    await userEvent.click(screen.getByRole('button', { name: 'Join' }));
    await screen.findByText(/You're in/i);

    fake.connected = true;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(fake.emittedArgs('playerRejoin')).toHaveLength(0);
  });

  it('captures answerResult emitted immediately with playerRejoin during reveal', async () => {
    localStorage.setItem(
      'quiz.playerSession',
      JSON.stringify({ code: 'WXYZ', playerId: 'p1', nickname: 'Alice' }),
    );
    fake.respondToAck('playerRejoin', () => {
      // Simulate server emitting answerResult in the same tick as the ack.
      queueMicrotask(() =>
        fake.serverEmit('answerResult', {
          questionId: 'q1',
          correct: true,
          correctIndex: 0,
          selectedIndex: 0,
          pointsAwarded: 900,
          totalScore: 900,
          rank: 1,
          streak: 1,
        }),
      );
      return {
        ok: true,
        playerId: 'p1',
        state: {
          ...questionState(['A', 'B', 'C', 'D']),
          phase: 'reveal',
          endsAt: null,
          revealedCorrectIndex: 0,
        },
      };
    });

    renderPlayer(fake, '/play');

    expect(await screen.findByText('Correct!')).toBeInTheDocument();
    expect(screen.getByText('+900')).toBeInTheDocument();
  });

  it('locks answer buttons after rejoining a question already answered', async () => {
    localStorage.setItem(
      'quiz.playerSession',
      JSON.stringify({ code: 'WXYZ', playerId: 'p1', nickname: 'Alice' }),
    );
    fake.respondToAck('playerRejoin', () => ({
      ok: true,
      playerId: 'p1',
      state: {
        ...questionState(['A', 'B', 'C', 'D']),
        players: [
          {
            id: 'p1',
            nickname: 'Alice',
            score: 0,
            connected: true,
            hasAnswered: true,
          },
        ],
      },
    }));

    renderPlayer(fake, '/play');

    expect(
      await screen.findByText(/Answer locked in — sit tight/i),
    ).toBeInTheDocument();
    for (const button of answerButtons()) {
      expect(button).toBeDisabled();
    }
  });

  it('does not send a duplicate playerRejoin when connect fires while rejoin is in flight', () => {
    localStorage.setItem(
      'quiz.playerSession',
      JSON.stringify({ code: 'WXYZ', playerId: 'p1', nickname: 'Alice' }),
    );
    // No ack responder registered, so the initial playerRejoin stays in flight.
    renderPlayer(fake, '/play');
    expect(fake.emittedArgs('playerRejoin')).toHaveLength(1);

    act(() => fake.serverEmit('connect'));
    expect(fake.emittedArgs('playerRejoin')).toHaveLength(1);
  });
});

describe('PlayerPage nickname cookie', () => {
  let fake: FakeSocket;

  beforeEach(() => {
    localStorage.clear();
    clearNicknameCookie();
    fake = new FakeSocket();
  });

  it('prefills the nickname from the cookie when there is no stored session', () => {
    document.cookie = 'quiz.nickname=Charlie; path=/';
    renderPlayer(fake, '/play?code=WXYZ');

    const nicknameInput = screen.getByLabelText<HTMLInputElement>('Nickname');
    expect(nicknameInput.value).toBe('Charlie');
  });

  it('remembers the nickname in a cookie after a successful join', async () => {
    fake.respondToAck('playerJoin', () => ({
      ok: true,
      playerId: 'p1',
      state: baseState(),
    }));
    renderPlayer(fake, '/play?code=WXYZ');

    await userEvent.type(screen.getByLabelText('Nickname'), 'Dana');
    await userEvent.click(screen.getByRole('button', { name: 'Join' }));
    await screen.findByText(/You're in/i);

    expect(document.cookie).toContain('quiz.nickname=Dana');
  });
});
