import type {
  AnswerResult,
  GameSettings,
  JoinAck,
  ObserverJoinAck,
  PublicGameState,
  Role,
} from './types.js';

export interface ServerToClientEvents {
  gameState: (state: PublicGameState) => void;
  answerResult: (result: AnswerResult) => void;
  errorMessage: (message: string) => void;
  reaction: (payload: { nickname: string; emoji: string }) => void;
}

export interface ClientToServerEvents {
  hostJoin: (
    payload: { code?: string; hostToken?: string },
    ack: (result: ObserverJoinAck) => void,
  ) => void;
  playerJoin: (
    payload: { code: string; nickname: string },
    ack: (result: JoinAck) => void,
  ) => void;
  playerRejoin: (
    payload: { code: string; playerId: string },
    ack: (result: JoinAck) => void,
  ) => void;
  hostStart: (settings: GameSettings) => void;
  hostNext: () => void;
  hostEnd: () => void;
  hostPlayAgain: () => void;
  submitAnswer: (payload: { optionIndex: number }) => void;
  playerLeave: () => void;
  sendReaction: (emoji: string) => void;
}

export type InterServerEvents = Record<string, never>;

export interface SocketData {
  role?: Role;
  code?: string;
  playerId?: string;
}
