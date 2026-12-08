import { createHash } from 'node:crypto';

import type { Question } from '@quiz/shared';

import { isDifficulty, shuffle as defaultShuffle } from './loader.js';

export interface OpenTdbResult {
  category: string;
  type: 'multiple' | 'boolean';
  difficulty: string;
  question: string;
  correct_answer: string;
  incorrect_answers: string[];
}

export type Shuffle = <T>(items: T[]) => T[];

export function decodeApiText(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function questionId(decodedText: string): string {
  const hash = createHash('sha1')
    .update(decodedText)
    .digest('hex')
    .slice(0, 10);
  return `otdb-${hash}`;
}

export function normalizeResult(
  raw: OpenTdbResult,
  shuffle: Shuffle = defaultShuffle,
): Question {
  const difficulty = decodeApiText(raw.difficulty);
  if (!isDifficulty(difficulty)) {
    throw new Error(
      `Unexpected difficulty "${difficulty}" from Open Trivia DB.`,
    );
  }

  const text = decodeApiText(raw.question);
  const options = shuffle([
    { text: decodeApiText(raw.correct_answer), correct: true },
    ...raw.incorrect_answers.map((answer) => ({
      text: decodeApiText(answer),
      correct: false,
    })),
  ]);

  return {
    id: questionId(text),
    category: decodeApiText(raw.category),
    difficulty,
    text,
    options: options.map((option) => option.text),
    correctIndex: options.findIndex((option) => option.correct),
  };
}

export function normalizeResults(
  results: OpenTdbResult[],
  shuffle: Shuffle = defaultShuffle,
): Question[] {
  const byId = new Map<string, Question>();
  for (const result of results) {
    let question: Question;
    try {
      question = normalizeResult(result, shuffle);
    } catch {
      continue;
    }
    if (!byId.has(question.id)) {
      byId.set(question.id, question);
    }
  }
  return [...byId.values()];
}
