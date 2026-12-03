/**
 * Repository: quiz progress (`quiz_state`, `quiz_answer_log`).
 *
 * Stores only what the feature needs to answer "what is my streak" and to avoid
 * serving the same question twice in a row to the same person. No message
 * content, no chat history — the bot has no message intent, so it could not
 * store one if it wanted to.
 */

import type { Database } from "./index.ts";
import type { QuizProgress } from "../features/utilities.ts";

export interface QuizStateRow extends QuizProgress {
  userId: string;
  lastQuestionId: string | null;
  updatedMs: number;
}

const EMPTY = (userId: string): QuizStateRow => ({
  userId,
  score: 0,
  answered: 0,
  correct: 0,
  streak: 0,
  bestStreak: 0,
  lastQuestionId: null,
  updatedMs: 0,
});

export class QuizRepo {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  get(userId: string): QuizStateRow {
    const row = this.db.get<Record<string, unknown>>("SELECT * FROM quiz_state WHERE user_id = ?", userId);
    return row ? rowToState(row) : EMPTY(userId);
  }

  /** Persist progress and log the answer atomically. */
  recordAnswer(userId: string, questionId: string, correct: boolean, progress: QuizProgress): void {
    const now = Date.now();
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO quiz_state (user_id, score, answered, correct, streak, best_streak, last_question_id, updated_ms)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(user_id) DO UPDATE SET
           score=excluded.score, answered=excluded.answered, correct=excluded.correct,
           streak=excluded.streak, best_streak=excluded.best_streak,
           last_question_id=excluded.last_question_id, updated_ms=excluded.updated_ms`,
        userId,
        progress.score,
        progress.answered,
        progress.correct,
        progress.streak,
        progress.bestStreak,
        questionId,
        now,
      );
      this.db.run(
        "INSERT INTO quiz_answer_log (user_id, question_id, correct, answered_ms) VALUES (?,?,?,?)",
        userId,
        questionId,
        correct ? 1 : 0,
        now,
      );
    });
  }

  reset(userId: string): void {
    const now = Date.now();
    this.db.run(
      `INSERT INTO quiz_state (user_id, score, answered, correct, streak, best_streak, last_question_id, updated_ms)
       VALUES (?,0,0,0,0,0,NULL,?)
       ON CONFLICT(user_id) DO UPDATE SET
         score=0, answered=0, correct=0, streak=0, best_streak=0, last_question_id=NULL, updated_ms=excluded.updated_ms`,
      userId,
      now,
    );
  }

  /** Question ids this user has already seen, most recent first. */
  recentQuestionIds(userId: string, limit = 20): string[] {
    return this.db
      .all<{ question_id: string }>(
        "SELECT question_id FROM quiz_answer_log WHERE user_id = ? ORDER BY id DESC LIMIT ?",
        userId,
        limit,
      )
      .map((r) => String(r.question_id));
  }

  leaderboard(limit = 10): QuizStateRow[] {
    const rows = this.db.all<Record<string, unknown>>(
      "SELECT * FROM quiz_state ORDER BY score DESC, best_streak DESC, updated_ms ASC LIMIT ?",
      limit,
    );
    return rows.map(rowToState);
  }
}

function rowToState(row: Record<string, unknown>): QuizStateRow {
  return {
    userId: String(row.user_id),
    score: Number(row.score ?? 0),
    answered: Number(row.answered ?? 0),
    correct: Number(row.correct ?? 0),
    streak: Number(row.streak ?? 0),
    bestStreak: Number(row.best_streak ?? 0),
    lastQuestionId: row.last_question_id !== null && row.last_question_id !== undefined ? String(row.last_question_id) : null,
    updatedMs: Number(row.updated_ms ?? 0),
  };
}
