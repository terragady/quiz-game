import type { AddressInfo } from 'node:net';

import type {
  ClientToServerEvents,
  GameSettings,
  JoinAck,
  ObserverJoinAck,
  PublicGameState,
  PublicQuestion,
  Question,
  ServerToClientEvents,
} from '@quiz/shared';
import { io as createClient } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createGameServer } from '../app.js';
import type { GameServerHandles } from '../app.js';

type ClientSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

const pool: Question[] = [
  {
    id: 'q1',
    category: 'Science',
    difficulty: 'easy',
    text: 'Q1',
    options: ['A', 'B', 'C', 'D'],
    correctIndex: 0,
  },
  {
    id: 'q2',
    category: 'Science',
    difficulty: 'easy',
    text: 'Q2',
    options: ['A', 'B', 'C', 'D'],
    correctIndex: 0,
  },
];

const settings: GameSettings = {
  questionCount: 2,
  secondsPerQuestion: 30,
  categories: [],
  difficulty: null,
  autoAdvance: false,
  revealSeconds: 5,
  leaderboardSeconds: 8,
  categoryIntro: false,
  showVoters: true,
  wrongAnswerPenalty: false,
  musicQuestions: false,
};

let handles: GameServerHandles;
let port: number;
const clients: ClientSocket[] = [];

beforeEach(async () => {
  handles = createGameServer(pool, { startCountdownMs: 0 });
  await new Promise<void>((resolve) => {
    handles.httpServer.listen(0, resolve);
  });
  port = (handles.httpServer.address() as AddressInfo).port;
});

afterEach(async () => {
  for (const client of clients) {
    client.disconnect();
  }
  clients.length = 0;
  handles.service.dispose();
  await new Promise<void>((resolve) => {
    void handles.io.close(() => resolve());
  });
});

function connect(): ClientSocket {
  const socket: ClientSocket = createClient(`http://localhost:${port}`, {
    forceNew: true,
    transports: ['websocket'],
  });
  clients.push(socket);
  return socket;
}

function hostJoin(
  socket: ClientSocket,
  code?: string,
  hostToken?: string,
): Promise<ObserverJoinAck> {
  return new Promise((resolve) =>
    socket.emit('hostJoin', { code, hostToken }, resolve),
  );
}

function playerJoin(
  socket: ClientSocket,
  code: string,
  nickname: string,
): Promise<JoinAck> {
  return new Promise((resolve) =>
    socket.emit('playerJoin', { code, nickname }, resolve),
  );
}

function playerRejoin(
  socket: ClientSocket,
  code: string,
  playerId: string,
): Promise<JoinAck> {
  return new Promise((resolve) =>
    socket.emit('playerRejoin', { code, playerId }, resolve),
  );
}

function waitForState(
  socket: ClientSocket,
  predicate: (state: PublicGameState) => boolean,
): Promise<PublicGameState> {
  return new Promise((resolve) => {
    const handler = (state: PublicGameState) => {
      if (predicate(state)) {
        socket.off('gameState', handler);
        resolve(state);
      }
    };
    socket.on('gameState', handler);
  });
}

async function nextQuestion(
  socket: ClientSocket,
): Promise<[PublicQuestion, number]> {
  const state = await waitForState(
    socket,
    (s) => s.phase === 'question' && s.currentQuestion !== null,
  );
  return [state.currentQuestion!, state.endsAt!];
}

describe('GameService integration', () => {
  it('runs a full round: join, start, answer, reveal, leaderboard', async () => {
    const host = connect();
    const hostAck = await hostJoin(host);
    expect(hostAck.ok).toBe(true);
    if (!hostAck.ok) {
      return;
    }
    const code = hostAck.state.code;
    expect(code).toHaveLength(4);
    expect(hostAck.hostToken).toBeTruthy();

    const player = connect();
    const hostSeesPlayer = waitForState(host, (s) => s.players.length === 1);
    const playerAck = await playerJoin(player, code, 'Alice');
    expect(playerAck.ok).toBe(true);
    const lobbyState = await hostSeesPlayer;
    expect(lobbyState.players[0]?.nickname).toBe('Alice');

    const questionArrives = nextQuestion(player);
    host.emit('hostStart', settings);
    const [question, endsAt] = await questionArrives;
    expect(question.number).toBe(1);
    expect(question.total).toBe(2);
    expect(endsAt).toBeGreaterThan(Date.now());

    const correctOption = question.options.indexOf('A');
    const answerResult = new Promise<{
      correct: boolean;
      pointsAwarded: number;
    }>((resolve) => player.once('answerResult', resolve));
    player.emit('submitAnswer', { optionIndex: correctOption });
    const result = await answerResult;
    expect(result.correct).toBe(true);
    expect(result.pointsAwarded).toBeGreaterThan(0);

    const leaderboardShown = waitForState(
      host,
      (s) => s.phase === 'leaderboard',
    );
    host.emit('hostNext');
    const leaderboardState = await leaderboardShown;
    expect(leaderboardState.leaderboard[0]?.nickname).toBe('Alice');
    expect(leaderboardState.leaderboard[0]?.score).toBeGreaterThan(0);
  });

  it('broadcasts a countdown phase before the first question starts', async () => {
    const server = createGameServer(pool, { startCountdownMs: 60 });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    const countdownPort = (server.httpServer.address() as AddressInfo).port;
    const local: ClientSocket[] = [];
    const localConnect = (): ClientSocket => {
      const socket: ClientSocket = createClient(
        `http://localhost:${countdownPort}`,
        { forceNew: true, transports: ['websocket'] },
      );
      local.push(socket);
      return socket;
    };
    try {
      const host = localConnect();
      const hostAck = await new Promise<ObserverJoinAck>((resolve) =>
        host.emit('hostJoin', {}, resolve),
      );
      expect(hostAck.ok).toBe(true);
      if (!hostAck.ok) {
        return;
      }
      const code = hostAck.state.code;

      const player = localConnect();
      await new Promise<JoinAck>((resolve) =>
        player.emit('playerJoin', { code, nickname: 'Alice' }, resolve),
      );
      const countdownSeen = waitForState(host, (s) => s.phase === 'countdown');
      const questionSeen = waitForState(host, (s) => s.phase === 'question');
      host.emit('hostStart', settings);

      const countdownState = await countdownSeen;
      expect(countdownState.currentQuestion).toBeNull();
      expect(countdownState.endsAt).toBeGreaterThan(Date.now());

      const questionState = await questionSeen;
      expect(questionState.currentQuestion?.number).toBe(1);
    } finally {
      for (const socket of local) {
        socket.disconnect();
      }
      server.service.dispose();
      await new Promise<void>((resolve) => server.io.close(() => resolve()));
    }
  });

  it('ignores hostNext during the countdown and still starts the first question', async () => {
    const server = createGameServer(pool, { startCountdownMs: 80 });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    const localPort = (server.httpServer.address() as AddressInfo).port;
    const local: ClientSocket[] = [];
    const localConnect = (): ClientSocket => {
      const socket: ClientSocket = createClient(
        `http://localhost:${localPort}`,
        {
          forceNew: true,
          transports: ['websocket'],
        },
      );
      local.push(socket);
      return socket;
    };
    try {
      const host = localConnect();
      const hostAck = await new Promise<ObserverJoinAck>((resolve) =>
        host.emit('hostJoin', {}, resolve),
      );
      expect(hostAck.ok).toBe(true);
      if (!hostAck.ok) {
        return;
      }
      const code = hostAck.state.code;

      const player = localConnect();
      await new Promise<JoinAck>((resolve) =>
        player.emit('playerJoin', { code, nickname: 'Alice' }, resolve),
      );
      const questionSeen = waitForState(host, (s) => s.phase === 'question');
      host.emit('hostStart', settings);
      host.emit('hostNext');

      const questionState = await questionSeen;
      expect(questionState.currentQuestion?.number).toBe(1);
    } finally {
      for (const socket of local) {
        socket.disconnect();
      }
      server.service.dispose();
      await new Promise<void>((resolve) => server.io.close(() => resolve()));
    }
  });

  it('auto-advances from reveal to leaderboard when autoAdvance is enabled', async () => {
    const host = connect();
    const hostAck = await hostJoin(host);
    expect(hostAck.ok).toBe(true);
    if (!hostAck.ok) {
      return;
    }
    const code = hostAck.state.code;

    const player = connect();
    await playerJoin(player, code, 'Alice');

    const questionArrives = nextQuestion(player);
    host.emit('hostStart', {
      ...settings,
      secondsPerQuestion: 120,
      autoAdvance: true,
      revealSeconds: 2,
    });
    await questionArrives;

    const leaderboardShown = waitForState(
      host,
      (s) => s.phase === 'leaderboard',
    );
    player.emit('submitAnswer', { optionIndex: 0 });
    const leaderboardState = await leaderboardShown;
    expect(leaderboardState.phase).toBe('leaderboard');
  });

  it('reveals without waiting when the last un-answered player disconnects', async () => {
    const host = connect();
    const hostAck = await hostJoin(host);
    expect(hostAck.ok).toBe(true);
    if (!hostAck.ok) {
      return;
    }
    const code = hostAck.state.code;

    const alice = connect();
    await playerJoin(alice, code, 'Alice');
    const bob = connect();
    await playerJoin(bob, code, 'Bob');

    const questionArrives = nextQuestion(alice);
    host.emit('hostStart', { ...settings, secondsPerQuestion: 120 });
    const [question] = await questionArrives;
    const correctOption = question.options.indexOf('A');

    const revealShown = waitForState(host, (s) => s.phase === 'reveal');
    alice.emit('submitAnswer', { optionIndex: correctOption });
    bob.disconnect();

    const revealState = await revealShown;
    expect(revealState.phase).toBe('reveal');
    expect(revealState.revealedCorrectIndex).toBe(correctOption);
  });

  it('gives each host its own room, rejoins with its token, and rejects unauthorized takeovers', async () => {
    const host1 = connect();
    const ack1 = await hostJoin(host1);
    const host2 = connect();
    const ack2 = await hostJoin(host2);
    expect(ack1.ok && ack2.ok).toBe(true);
    if (!ack1.ok || !ack2.ok) {
      return;
    }

    expect(ack1.state.code).not.toBe(ack2.state.code);

    const player = connect();
    await playerJoin(player, ack1.state.code, 'Alice');

    const intruder = connect();
    const intruderAck = await hostJoin(intruder, ack1.state.code, 'wrong');
    expect(intruderAck.ok).toBe(false);

    const rejoin = connect();
    const rejoinAck = await hostJoin(rejoin, ack1.state.code, ack1.hostToken);
    expect(rejoinAck.ok).toBe(true);
    if (!rejoinAck.ok) {
      return;
    }
    expect(rejoinAck.state.code).toBe(ack1.state.code);
    expect(rejoinAck.state.players.map((p) => p.nickname)).toEqual(['Alice']);
  });

  it('creates a fresh room when rejoining a code that no longer exists', async () => {
    const host = connect();
    const ack = await hostJoin(host, 'ZZZZ');
    expect(ack.ok).toBe(true);
    if (!ack.ok) {
      return;
    }
    expect(ack.state.code).not.toBe('ZZZZ');
    expect(ack.state.phase).toBe('lobby');
  });

  it('rejects joining with an unknown code', async () => {
    const host = connect();
    await hostJoin(host);
    const player = connect();
    const ack = await playerJoin(player, 'ZZZZ', 'Bob');
    expect(ack.ok).toBe(false);
    if (ack.ok) {
      return;
    }
    expect(ack.error).toMatch(/not found/i);
  });

  it('lets a dropped player rejoin on a new socket and keep answering', async () => {
    const host = connect();
    const hostAck = await hostJoin(host);
    expect(hostAck.ok).toBe(true);
    if (!hostAck.ok) {
      return;
    }
    const code = hostAck.state.code;

    const player = connect();
    const joinAck = await playerJoin(player, code, 'Alice');
    expect(joinAck.ok).toBe(true);
    if (!joinAck.ok) {
      return;
    }
    const { playerId } = joinAck;

    const questionArrives = nextQuestion(host);
    host.emit('hostStart', { ...settings, secondsPerQuestion: 120 });
    const [question] = await questionArrives;
    const correctOption = question.options.indexOf('A');

    const seenOffline = waitForState(host, (s) =>
      s.players.some((p) => !p.connected),
    );
    player.disconnect();
    await seenOffline;

    const revived = connect();
    const rejoinAck = await playerRejoin(revived, code, playerId);
    expect(rejoinAck.ok).toBe(true);
    if (!rejoinAck.ok) {
      return;
    }
    expect(rejoinAck.playerId).toBe(playerId);
    expect(rejoinAck.state.players[0]?.connected).toBe(true);

    const answered = new Promise<{ correct: boolean }>((resolve) =>
      revived.once('answerResult', resolve),
    );
    revived.emit('submitAnswer', { optionIndex: correctOption });
    const result = await answered;
    expect(result.correct).toBe(true);
  });

  it('removes a player from the room when they leave', async () => {
    const host = connect();
    const hostAck = await hostJoin(host);
    expect(hostAck.ok).toBe(true);
    if (!hostAck.ok) {
      return;
    }
    const code = hostAck.state.code;

    const alice = connect();
    await playerJoin(alice, code, 'Alice');
    const bob = connect();
    await playerJoin(bob, code, 'Bob');
    await waitForState(host, (s) => s.players.length === 2);

    const bobGone = waitForState(
      host,
      (s) => s.players.length === 1 && s.players[0]?.nickname === 'Alice',
    );
    bob.emit('playerLeave');
    const state = await bobGone;
    expect(state.playerCount).toBe(1);
    expect(state.players.map((p) => p.nickname)).toEqual(['Alice']);

    // Bob can rejoin fresh under the same nickname since he was removed.
    const bobAgain = await playerJoin(bob, code, 'Bob');
    expect(bobAgain.ok).toBe(true);
  });

  it('rejects a rejoin for an unknown player id', async () => {
    const host = connect();
    const hostAck = await hostJoin(host);
    expect(hostAck.ok).toBe(true);
    if (!hostAck.ok) {
      return;
    }

    const player = connect();
    const ack = await playerRejoin(player, hostAck.state.code, 'not-a-real-id');
    expect(ack.ok).toBe(false);
    if (ack.ok) {
      return;
    }
    expect(ack.error).toMatch(/session/i);
  });

  it('reports the game code on the health endpoint server', async () => {
    const response = await fetch(`http://localhost:${port}/healthz`);
    const body = (await response.json()) as { status: string };
    expect(body.status).toBe('ok');
  });
});

describe('GameService category intro', () => {
  it('shows the category, then starts the question by itself', async () => {
    const server = createGameServer(pool, { startCountdownMs: 0, introMs: 50 });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    const introPort = (server.httpServer.address() as AddressInfo).port;
    const local: ClientSocket[] = [];
    const localConnect = (): ClientSocket => {
      const socket: ClientSocket = createClient(
        `http://localhost:${introPort}`,
        {
          forceNew: true,
          transports: ['websocket'],
        },
      );
      local.push(socket);
      return socket;
    };
    try {
      const host = localConnect();
      const hostAck = await new Promise<ObserverJoinAck>((resolve) =>
        host.emit('hostJoin', {}, resolve),
      );
      if (!hostAck.ok) {
        throw new Error('host join failed');
      }
      const player = localConnect();
      await new Promise<JoinAck>((resolve) =>
        player.emit(
          'playerJoin',
          { code: hostAck.state.code, nickname: 'Alice' },
          resolve,
        ),
      );

      const introShown = waitForState(host, (s) => s.phase === 'intro');
      const questionArrives = nextQuestion(player);
      host.emit('hostStart', { ...settings, categoryIntro: true });
      const intro = await introShown;
      expect(intro.upcoming).toEqual({
        category: 'Science',
        number: 1,
        total: 2,
      });
      const [question] = await questionArrives;
      expect(question.number).toBe(1);
    } finally {
      for (const socket of local) {
        socket.disconnect();
      }
      server.service.dispose();
      await new Promise<void>((resolve) => server.io.close(() => resolve()));
    }
  });
});

describe('GameService reactions', () => {
  it('passes allowed emojis to the room, at most one per cooldown', async () => {
    const host = connect();
    const hostAck = await hostJoin(host);
    if (!hostAck.ok) {
      throw new Error('host join failed');
    }
    const player = connect();
    await playerJoin(player, hostAck.state.code, 'Alice');

    const received: { nickname: string; emoji: string }[] = [];
    host.on('reaction', (payload) => received.push(payload));
    player.emit('sendReaction', 'not an emoji');
    player.emit('sendReaction', '👏');
    player.emit('sendReaction', '🔥');
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(received).toEqual([{ nickname: 'Alice', emoji: '👏' }]);
  });
});

describe('GameService play again', () => {
  it('sends everyone back to the lobby of the same room and plays another round', async () => {
    const host = connect();
    const hostAck = await hostJoin(host);
    if (!hostAck.ok) {
      throw new Error('host join failed');
    }
    const code = hostAck.state.code;
    const player = connect();
    const playerAck = await playerJoin(player, code, 'Alice');
    if (!playerAck.ok) {
      throw new Error('player join failed');
    }

    const firstQuestion = nextQuestion(player);
    host.emit('hostStart', settings);
    const [question] = await firstQuestion;
    const revealed = waitForState(host, (s) => s.phase === 'reveal');
    player.emit('submitAnswer', { optionIndex: question.options.indexOf('A') });
    await revealed;
    const ended = waitForState(host, (s) => s.phase === 'ended');
    host.emit('hostEnd');
    expect((await ended).leaderboard[0]?.score).toBeGreaterThan(0);

    const hostLobby = waitForState(host, (s) => s.phase === 'lobby');
    const playerLobby = waitForState(player, (s) => s.phase === 'lobby');
    host.emit('hostPlayAgain');
    const [hostState, playerState] = await Promise.all([
      hostLobby,
      playerLobby,
    ]);
    expect(hostState.code).toBe(code);
    expect(playerState.players).toEqual([
      expect.objectContaining({
        id: playerAck.playerId,
        nickname: 'Alice',
        score: 0,
      }),
    ]);

    const secondQuestion = nextQuestion(player);
    host.emit('hostStart', settings);
    const [next] = await secondQuestion;
    expect(next.number).toBe(1);
  });

  it('only lets the host play again, and only once the game has ended', async () => {
    const host = connect();
    const hostAck = await hostJoin(host);
    if (!hostAck.ok) {
      throw new Error('host join failed');
    }
    const player = connect();
    await playerJoin(player, hostAck.state.code, 'Alice');

    const playerError = new Promise<string>((resolve) =>
      player.once('errorMessage', resolve),
    );
    player.emit('hostPlayAgain');
    expect(await playerError).toBe('You are not the host of a game.');

    const started = waitForState(host, (s) => s.phase === 'countdown');
    host.emit('hostStart', settings);
    await started;
    const hostError = new Promise<string>((resolve) =>
      host.once('errorMessage', resolve),
    );
    host.emit('hostPlayAgain');
    expect(await hostError).toBe('The game has not ended yet.');
  });
});

describe('GameService robustness', () => {
  it('detaches a socket from its old room when joining another room', async () => {
    const hostA = connect();
    const ackA = await hostJoin(hostA);
    const hostB = connect();
    const ackB = await hostJoin(hostB);
    if (!ackA.ok || !ackB.ok) {
      throw new Error('host join failed');
    }

    const player = connect();
    await playerJoin(player, ackA.state.code, 'Alice');

    const hostASeesOffline = waitForState(hostA, (s) =>
      s.players.some((p) => p.nickname === 'Alice' && !p.connected),
    );
    const joinB = await playerJoin(player, ackB.state.code, 'Alice');
    expect(joinB.ok).toBe(true);
    await hostASeesOffline;

    // Room A events must no longer reach the player after joining Room B.
    const receivedCodes: string[] = [];
    player.on('gameState', (s) => receivedCodes.push(s.code));
    hostA.emit('hostEnd');
    await waitForState(hostA, (s) => s.phase === 'ended');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(receivedCodes).not.toContain(ackA.state.code);
  });

  it('handles malformed payloads without crashing the server', async () => {
    const socket = connect();
    await new Promise<void>((resolve) => socket.once('connect', resolve));

    const bad = socket as unknown as {
      emit: (event: string, ...args: unknown[]) => void;
    };
    bad.emit('hostJoin', null);
    bad.emit('playerJoin', null);
    bad.emit('playerRejoin', { code: 123, playerId: null });
    bad.emit('submitAnswer', null);
    bad.emit('sendReaction', 42);

    const ack = await hostJoin(socket);
    expect(ack.ok).toBe(true);
  });

  it('enforces the maxRooms cap', async () => {
    const server = createGameServer(pool, { maxRooms: 1 });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    const capPort = (server.httpServer.address() as AddressInfo).port;
    const local: ClientSocket[] = [];
    const localConnect = (): ClientSocket => {
      const s: ClientSocket = createClient(`http://localhost:${capPort}`, {
        forceNew: true,
        transports: ['websocket'],
      });
      local.push(s);
      return s;
    };
    try {
      const first = await hostJoin(localConnect());
      const second = await hostJoin(localConnect());
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(false);
    } finally {
      for (const s of local) {
        s.disconnect();
      }
      server.service.dispose();
      await new Promise<void>((resolve) => server.io.close(() => resolve()));
    }
  });
});
