import type {
  ClientToServerEvents,
  GameSettings,
  InterServerEvents,
  Question,
  Role,
  ServerToClientEvents,
  SocketData,
} from '@quiz/shared';
import {
  REACTION_COOLDOWN_MS,
  REACTIONS,
  START_COUNTDOWN_SECONDS,
} from '@quiz/shared';
import type { Server, Socket } from 'socket.io';

import { generateGameCode } from './code.js';
import { GameManager } from './GameManager.js';

type QuizServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

type QuizSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

const ROOM_CLEANUP_GRACE_MS = 5 * 60 * 1000;
const MAX_ROOMS = 500;

export interface GameServiceOptions {
  startCountdownMs?: number;
  introMs?: number;
  maxRooms?: number;
}

function normalizeCode(code: string): string {
  return code.trim().toUpperCase();
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function callAck(ack: unknown, result: unknown): void {
  if (typeof ack === 'function') {
    (ack as (value: unknown) => void)(result);
  }
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong.';
}

export class GameService {
  private readonly games = new Map<string, GameManager>();
  private readonly phaseTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly cleanupTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly playerSockets = new Map<string, string>();
  private readonly lastReactionAt = new Map<string, number>();
  private readonly startCountdownMs: number;
  private readonly introMs: number | undefined;
  private readonly maxRooms: number;

  constructor(
    private readonly io: QuizServer,
    private readonly questionPool: Question[],
    options: GameServiceOptions = {},
  ) {
    this.startCountdownMs =
      options.startCountdownMs ?? START_COUNTDOWN_SECONDS * 1000;
    this.introMs = options.introMs;
    this.maxRooms = options.maxRooms ?? MAX_ROOMS;
  }

  register(socket: QuizSocket): void {
    socket.on('hostJoin', (payload, ack) => {
      const data = asRecord(payload);
      const code = typeof data.code === 'string' ? data.code : undefined;
      const hostToken =
        typeof data.hostToken === 'string' ? data.hostToken : undefined;
      const existing = code ? this.games.get(normalizeCode(code)) : undefined;
      if (existing && existing.hostToken !== hostToken) {
        callAck(ack, {
          ok: false,
          error: 'Not authorized to host this game.',
        });
        return;
      }
      let game: GameManager;
      try {
        game = existing ?? this.createRoom();
      } catch (error) {
        callAck(ack, { ok: false, error: toMessage(error) });
        return;
      }
      this.detachSocket(socket, game.code, 'host');
      this.cancelCleanup(game.code);
      socket.data.role = 'host';
      socket.data.code = game.code;
      socket.data.playerId = undefined;
      void socket.join(game.code);
      callAck(ack, {
        ok: true,
        state: game.getPublicState(),
        hostToken: game.hostToken,
      });
    });

    socket.on('playerJoin', (payload, ack) => {
      const data = asRecord(payload);
      const code = typeof data.code === 'string' ? data.code : '';
      const nickname = typeof data.nickname === 'string' ? data.nickname : '';
      const game = code ? this.games.get(normalizeCode(code)) : undefined;
      if (!game) {
        callAck(ack, { ok: false, error: 'Game not found.' });
        return;
      }
      try {
        const playerId = game.addPlayer(nickname);
        this.detachSocket(socket, game.code, 'player', playerId);
        socket.data.role = 'player';
        socket.data.code = game.code;
        socket.data.playerId = playerId;
        this.playerSockets.set(playerId, socket.id);
        this.cancelCleanup(game.code);
        void socket.join(game.code);
        callAck(ack, { ok: true, playerId, state: game.getPublicState() });
        this.broadcastState(game.code);
      } catch (error) {
        callAck(ack, { ok: false, error: toMessage(error) });
      }
    });

    socket.on('playerRejoin', (payload, ack) => {
      const data = asRecord(payload);
      const code = typeof data.code === 'string' ? data.code : '';
      const playerId = typeof data.playerId === 'string' ? data.playerId : '';
      const game = code ? this.games.get(normalizeCode(code)) : undefined;
      if (!game || !playerId || !game.hasPlayer(playerId)) {
        callAck(ack, { ok: false, error: 'Your game session has expired.' });
        return;
      }
      this.detachSocket(socket, game.code, 'player', playerId);
      socket.data.role = 'player';
      socket.data.code = game.code;
      socket.data.playerId = playerId;
      this.playerSockets.set(playerId, socket.id);
      game.setConnected(playerId, true);
      this.cancelCleanup(game.code);
      void socket.join(game.code);
      callAck(ack, { ok: true, playerId, state: game.getPublicState() });
      this.broadcastState(game.code);
      if (game.phase === 'reveal') {
        socket.emit('answerResult', game.getAnswerResult(playerId));
      }
    });

    socket.on('hostStart', (settings: GameSettings) => {
      const game = this.requireControllerGame(socket);
      if (!game) {
        return;
      }
      try {
        game.start(settings);
      } catch (error) {
        socket.emit('errorMessage', toMessage(error));
        return;
      }
      this.onCountdownBegan(game.code);
    });

    socket.on('hostNext', () => {
      const game = this.requireControllerGame(socket);
      if (!game) {
        return;
      }
      this.applyAdvance(game.code);
    });

    socket.on('hostEnd', () => {
      const game = this.requireControllerGame(socket);
      if (!game) {
        return;
      }
      this.clearTimer(game.code);
      game.end();
      this.broadcastState(game.code);
    });

    socket.on('hostPlayAgain', () => {
      const game = this.requireControllerGame(socket);
      if (!game) {
        return;
      }
      try {
        game.resetToLobby();
      } catch (error) {
        socket.emit('errorMessage', toMessage(error));
        return;
      }
      this.clearTimer(game.code);
      this.broadcastState(game.code);
    });

    socket.on('submitAnswer', (payload) => {
      const game = this.socketGame(socket);
      const playerId = socket.data.playerId;
      if (!game || !playerId) {
        socket.emit('errorMessage', 'You are not in a game.');
        return;
      }
      const { optionIndex } = asRecord(payload);
      if (typeof optionIndex !== 'number') {
        socket.emit('errorMessage', 'Invalid option.');
        return;
      }
      try {
        const result = game.submitAnswer(playerId, optionIndex);
        if (!result.accepted) {
          socket.emit('errorMessage', result.reason ?? 'Answer not accepted.');
          return;
        }
      } catch (error) {
        socket.emit('errorMessage', toMessage(error));
        return;
      }
      this.broadcastState(game.code);
      if (game.allConnectedAnswered()) {
        this.revealNow(game.code);
      }
    });

    socket.on('sendReaction', (emoji) => {
      if (typeof emoji !== 'string') {
        return;
      }
      const game = this.socketGame(socket);
      const playerId = socket.data.playerId;
      if (!game || !playerId) {
        return;
      }
      if (!(REACTIONS as readonly string[]).includes(emoji)) {
        return;
      }
      const nickname = game.nicknameOf(playerId);
      if (!nickname) {
        return;
      }
      const now = Date.now();
      if (
        now - (this.lastReactionAt.get(playerId) ?? 0) <
        REACTION_COOLDOWN_MS
      ) {
        return;
      }
      this.lastReactionAt.set(playerId, now);
      this.io.to(game.code).emit('reaction', { nickname, emoji });
    });

    socket.on('playerLeave', () => {
      const { playerId, code } = socket.data;
      const game = code ? this.games.get(code) : undefined;
      if (!playerId || !game) {
        return;
      }
      game.removePlayer(playerId);
      this.playerSockets.delete(playerId);
      this.lastReactionAt.delete(playerId);
      socket.data.playerId = undefined;
      socket.data.code = undefined;
      socket.data.role = undefined;
      void socket.leave(game.code);
      this.broadcastState(game.code);
      if (game.phase === 'question' && game.allConnectedAnswered()) {
        this.revealNow(game.code);
      }
      this.scheduleCleanupIfEmpty(game.code);
    });

    socket.on('disconnect', () => {
      this.detachSocket(socket);
    });
  }

  dispose(): void {
    for (const code of this.phaseTimers.keys()) {
      this.clearTimer(code);
    }
    for (const timer of this.cleanupTimers.values()) {
      clearTimeout(timer);
    }
    this.cleanupTimers.clear();
  }

  private createRoom(): GameManager {
    if (this.games.size >= this.maxRooms) {
      throw new Error('Too many active games. Please try again later.');
    }
    let code = generateGameCode();
    while (this.games.has(code)) {
      code = generateGameCode();
    }
    const game = new GameManager({
      code,
      questionPool: this.questionPool,
      startCountdownMs: this.startCountdownMs,
      introMs: this.introMs,
    });
    this.games.set(code, game);
    return game;
  }

  private removeRoom(code: string): void {
    this.clearTimer(code);
    const cleanup = this.cleanupTimers.get(code);
    if (cleanup) {
      clearTimeout(cleanup);
      this.cleanupTimers.delete(code);
    }
    this.games.delete(code);
  }

  private cancelCleanup(code: string): void {
    const timer = this.cleanupTimers.get(code);
    if (timer) {
      clearTimeout(timer);
      this.cleanupTimers.delete(code);
    }
  }

  private scheduleCleanupIfEmpty(code: string): void {
    if (!this.games.has(code)) {
      return;
    }
    if ((this.io.sockets.adapter.rooms.get(code)?.size ?? 0) > 0) {
      return;
    }
    this.cancelCleanup(code);
    this.cleanupTimers.set(
      code,
      setTimeout(() => this.removeRoom(code), ROOM_CLEANUP_GRACE_MS),
    );
  }

  private socketGame(socket: QuizSocket): GameManager | undefined {
    return socket.data.code ? this.games.get(socket.data.code) : undefined;
  }

  private requireControllerGame(socket: QuizSocket): GameManager | null {
    const game = this.socketGame(socket);
    if (socket.data.role !== 'host' || !game) {
      socket.emit('errorMessage', 'You are not the host of a game.');
      return null;
    }
    return game;
  }

  private detachSocket(
    socket: QuizSocket,
    nextCode?: string,
    nextRole?: Role,
    nextPlayerId?: string,
  ): void {
    const { playerId, code } = socket.data;
    const sameSeat =
      nextRole === 'player' &&
      nextCode !== undefined &&
      code === nextCode &&
      playerId === nextPlayerId;

    if (playerId && code && !sameSeat) {
      const prevGame = this.games.get(code);
      if (prevGame && this.playerSockets.get(playerId) === socket.id) {
        prevGame.setConnected(playerId, false);
        this.playerSockets.delete(playerId);
        this.lastReactionAt.delete(playerId);
        this.broadcastState(prevGame.code);
        if (prevGame.phase === 'question' && prevGame.allConnectedAnswered()) {
          this.revealNow(prevGame.code);
        }
      }
      socket.data.playerId = undefined;
    }

    if (code && code !== nextCode) {
      void socket.leave(code);
      this.scheduleCleanupIfEmpty(code);
    }
  }

  private onCountdownBegan(code: string): void {
    const game = this.games.get(code);
    if (!game) {
      return;
    }
    const state = game.getPublicState();
    this.broadcastState(code, state);
    if (state.endsAt !== null) {
      this.scheduleCountdown(code, state.endsAt);
    }
  }

  private beginFirstQuestion(code: string): void {
    const game = this.games.get(code);
    if (game?.phase !== 'countdown') {
      return;
    }
    this.clearTimer(code);
    game.beginQuestions();
    this.onNextQuestion(code);
  }

  private onNextQuestion(code: string): void {
    const game = this.games.get(code);
    if (!game) {
      return;
    }
    if (game.phase === 'intro') {
      this.onIntroBegan(code);
    } else {
      this.onQuestionBegan(code);
    }
  }

  private onIntroBegan(code: string): void {
    const game = this.games.get(code);
    if (!game) {
      return;
    }
    const state = game.getPublicState();
    this.broadcastState(code, state);
    if (state.endsAt === null) {
      return;
    }
    const delay = Math.max(0, state.endsAt - Date.now());
    this.clearTimer(code);
    this.phaseTimers.set(
      code,
      setTimeout(() => this.startQuestionNow(code), delay),
    );
  }

  private startQuestionNow(code: string): void {
    const game = this.games.get(code);
    if (game?.phase !== 'intro') {
      return;
    }
    this.clearTimer(code);
    game.startQuestion();
    this.onQuestionBegan(code);
  }

  private scheduleCountdown(code: string, endsAt: number): void {
    this.clearTimer(code);
    const delay = Math.max(0, endsAt - Date.now());
    this.phaseTimers.set(
      code,
      setTimeout(() => this.beginFirstQuestion(code), delay),
    );
  }

  private onQuestionBegan(code: string): void {
    const game = this.games.get(code);
    if (!game) {
      return;
    }
    const state = game.getPublicState();
    this.broadcastState(code, state);
    if (state.currentQuestion && state.endsAt !== null) {
      this.scheduleReveal(code, state.endsAt);
    }
  }

  private revealNow(code: string): void {
    const game = this.games.get(code);
    if (game?.phase !== 'question') {
      return;
    }
    this.clearTimer(code);
    game.reveal();
    this.onReveal(code);
    this.scheduleAutoAdvance(code);
  }

  private applyAdvance(code: string): void {
    const game = this.games.get(code);
    if (!game) {
      return;
    }
    if (game.phase === 'countdown') {
      return;
    }
    this.clearTimer(code);
    const before = game.phase;
    game.advance();
    const after = game.phase;
    if (before === 'question' && after === 'reveal') {
      this.onReveal(code);
    } else if (after === 'question' || after === 'intro') {
      this.onNextQuestion(code);
    } else {
      this.broadcastState(code);
    }
    this.scheduleAutoAdvance(code);
  }

  private scheduleAutoAdvance(code: string): void {
    const game = this.games.get(code);
    if (!game) {
      return;
    }
    const { settings } = game.getPublicState();
    if (!settings.autoAdvance) {
      return;
    }
    let delaySeconds: number;
    if (game.phase === 'reveal') {
      delaySeconds = settings.revealSeconds;
    } else if (game.phase === 'leaderboard') {
      delaySeconds = settings.leaderboardSeconds;
    } else {
      return;
    }
    this.clearTimer(code);
    this.phaseTimers.set(
      code,
      setTimeout(() => this.applyAdvance(code), delaySeconds * 1000),
    );
  }

  private onReveal(code: string): void {
    const game = this.games.get(code);
    if (!game) {
      return;
    }
    for (const [playerId, socketId] of this.playerSockets) {
      if (game.hasPlayer(playerId)) {
        this.io
          .to(socketId)
          .emit('answerResult', game.getAnswerResult(playerId));
      }
    }
    this.broadcastState(code);
  }

  private scheduleReveal(code: string, endsAt: number): void {
    this.clearTimer(code);
    const delay = Math.max(0, endsAt - Date.now());
    this.phaseTimers.set(
      code,
      setTimeout(() => this.revealNow(code), delay),
    );
  }

  private clearTimer(code: string): void {
    const timer = this.phaseTimers.get(code);
    if (timer) {
      clearTimeout(timer);
      this.phaseTimers.delete(code);
    }
  }

  private broadcastState(
    code: string,
    state = this.games.get(code)?.getPublicState(),
  ): void {
    if (state) {
      this.io.to(code).emit('gameState', state);
    }
  }
}
