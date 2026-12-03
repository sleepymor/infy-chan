/**
 * Curated daily lines + personality dialogue. Hand-written, deterministic
 * selection (seeded by day/user), no generation, and no message sniffing. The
 * one exception is the opt-in mention reply path (`features/mention-chat.ts`),
 * which reads text only when the bot is directly @mentioned.
 *
 * The daily post is encouragement plus one concrete engineering habit. It never
 * claims anything about a specific person, course, or system, and it never
 * impersonates an official ITK announcement — every line is labelled as the bot's
 * own words.
 */

import type { DailyLine } from "../features/utilities.ts";

export const DAILY_LINES: readonly DailyLine[] = [
  { text: "Read the error message all the way to the end. It was written by someone who already solved this.", source: "Infy-chan" },
  { text: "A reproducer is worth a hundred theories. Make it fail on demand, then it is just a bug.", source: "Infy-chan" },
  { text: "Name things for what they do, not what they avoid. `retryUntilTimeout` beats `fixBug2`.", source: "Infy-chan" },
  { text: "The cheapest bug to fix is the one your test caught before a user did.", source: "Infy-chan" },
  { text: "If it works and you do not know why, write down the why today. Future you is not as clever as you think.", source: "Infy-chan" },
  { text: "Small commits, boring deploys. Excitement belongs in the problem, not the release.", source: "Infy-chan" },
  { text: "Measure before optimising. Most programs spend their time in one place, and it is rarely where you guessed.", source: "Infy-chan" },
  { text: "Comments explain why. Code explains what. When they disagree, both are wrong.", source: "Infy-chan" },
  { text: "Delete the dead branch. Version control remembers so your codebase does not have to.", source: "Infy-chan" },
  { text: "Your API is a promise. Document the promise, then test that you keep it.", source: "Infy-chan" },
  { text: "Timeouts are not pessimism, they are courtesy to whoever reads the log at 03:00.", source: "Infy-chan" },
  { text: "Understand the problem. Build directly. Verify the result. In that order — skipping a step costs you the other two.", source: "Infy-chan" },
  { text: "A flaky test is a bug in the test, not bad luck. Chase it once and it stops charging rent.", source: "Infy-chan" },
  { text: "Prefer the solution you can explain in one sentence. Complexity is a loan at a high interest rate.", source: "Infy-chan" },
  { text: "Backups you have not restored are opinions, not plans.", source: "Infy-chan" },
  { text: "Logs are a product. Someone downstream has to act on them, so write for that person.", source: "Infy-chan" },
  { text: "When two designs tie, pick the one that is easier to undo.", source: "Infy-chan" },
  { text: "Learn one tool properly. Depth transfers; a pile of half-set-up frameworks does not.", source: "Infy-chan" },
  { text: "The database is not a cache and the cache is not a database. Decide which one tells the truth.", source: "Infy-chan" },
  { text: "Review code like the author will read it: firm on substance, light on style.", source: "Infy-chan" },
  { text: "If you cannot debug it, add observability first. Guessing against a silent system is gambling.", source: "Infy-chan" },
  { text: "Ship the narrow version. A feature one person uses beats a design ten people wait for.", source: "Infy-chan" },
  { text: "Security is a default, not an extra. Make the safe path the lazy path.", source: "Infy-chan" },
  { text: "Refactor while the tests are green, not after they turn red.", source: "Infy-chan" },
  { text: "Read other people's code once a week. It is the fastest way to stop being surprised by your own.", source: "Infy-chan" },
  { text: "Every abstraction wants a tax. Pay it only when you have the second use case, not the first.", source: "Infy-chan" },
  { text: "Determinism is a feature. Same input, same output, same time next Tuesday.", source: "Infy-chan" },
  { text: "A retry without a backoff is just a way to be politely refused faster.", source: "Infy-chan" },
  { text: "Write the migration and the rollback in the same commit. One of them will be needed at 02:00.", source: "Infy-chan" },
  { text: "Understand the stack under your stack. Somewhere below you, a socket is doing all the work.", source: "Infy-chan" },
];

/** Short replies for personality commands. Curated, never generated. */
export const DIALOGUE = {
  about: [
    "I'm Infy-chan, the cheerful, tech-savvy kouhai of the ITK Informatics community. I watch the services you depend on, keep a security radar running, and pick one repository a week worth reading. Motto: \"Let's debug today and grow together!\"",
  ],
  privacy: [
    "I only look at message content when you @mention me directly, and only the last few messages from that channel today are used as context. I never store message text. Narration and replies run on a loopback model on the same machine — nothing is sent to a hosted or paid API, and the operator can turn mention replies off. Admin data I keep (reports, monitor state) lives in my SQLite file; the schema is in the README.",
  ],
  limits: [
    "Honest limits: my security radar is general intelligence, not a finding about ITK systems. My status view is only as good as Uptime Kuma plus my own HTTPS probes of allowlisted ITK hosts. I'm a rule-based bot with a small local model for optional narration and mention replies — not an autonomous AI, and I won't claim ITK is compromised without credible evidence.",
  ],
} as const;

export default DAILY_LINES;
