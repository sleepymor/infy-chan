/**
 * Curated quiz bank — Informatics fundamentals. Hand-written, no generation, no
 * network. Answers are indices into `options`; a test asserts every entry is
 * internally consistent (in-range answer, >= 2 options, unique option text).
 *
 * Keep explanations substantive: the point of `/quiz` is the explanation, not the
 * score. Nothing here is course-specific to ITK so a wrong answer never implies
 * anything about a real class or grade.
 */

import type { QuizQuestion } from "../features/utilities.ts";

export const QUIZ_BANK: readonly QuizQuestion[] = [
  {
    id: "big-o-binary-search",
    category: "Algorithms",
    prompt: "What is the worst-case time complexity of binary search on a sorted array of n elements?",
    options: ["O(n)", "O(log n)", "O(n log n)", "O(1)"],
    answer: 1,
    explanation:
      "Each comparison halves the search space, so at most log2(n) + 1 comparisons are needed. O(1) would require direct addressing by value.",
  },
  {
    id: "hash-collision",
    category: "Data structures",
    prompt: "A hash table uses separate chaining. With n items in m buckets and a good hash function, expected lookup cost is:",
    options: ["O(n/m)", "O(m/n)", "O(n)", "O(log m)"],
    answer: 0,
    explanation:
      "Load factor alpha = n/m is the expected chain length, so lookup is O(1 + alpha). Worst case stays O(n) when every key collides.",
  },
  {
    id: "tcp-handshake",
    category: "Networking",
    prompt: "How many round trips does a standard TCP handshake take before the client can send application data (TCP, no TLS)?",
    options: ["0", "1", "2", "3"],
    answer: 1,
    explanation:
      "SYN, SYN-ACK, ACK. The third packet (ACK) can carry data, so one full round trip precedes client data. TLS adds more on top.",
  },
  {
    id: "http-status-401-403",
    category: "Web",
    prompt: "A request returns 403 instead of 401. What is the meaningful difference?",
    options: [
      "403 means the server did not authenticate the client; 401 means it did",
      "401 means authentication is required/has failed; 403 means the server understood and refuses regardless",
      "403 is a client typo in the URL",
      "There is no difference; they are interchangeable",
    ],
    answer: 1,
    explanation:
      "401 challenges for credentials (WWW-Authenticate). 403 says 'I know who you are (or do not care) and the answer is no'. Retrying with the same credentials will not help.",
  },
  {
    id: "git-rebase-vs-merge",
    category: "Tooling",
    prompt: "You rebase a branch that other people have already pulled. What is the practical consequence?",
    options: [
      "Nothing, rebase is always safe",
      "Their history diverges and they must force-pull, risking lost work",
      "Git automatically merges for them",
      "The remote branch is deleted",
    ],
    answer: 1,
    explanation:
      "Rebase rewrites commit hashes. Shared branches must be merged, not rebased, or everyone downstream has to reconcile diverged history — hence 'never rebase public branches'.",
  },
  {
    id: "sql-injection-parameterised",
    category: "Security",
    prompt: "Why does a parameterised query stop SQL injection better than escaping quotes?",
    options: [
      "It rejects strings containing quotes",
      "Data and code travel on separate channels, so input can never become syntax",
      "It encrypts the query",
      "It runs faster so injection has no time to work",
    ],
    answer: 1,
    explanation:
      "The statement shape is sent and parsed first; values arrive afterwards as bound parameters. Escaping is a blacklist that depends on getting every edge case right, including charset tricks.",
  },
  {
    id: "recursion-depth",
    category: "Algorithms",
    prompt: "Naive recursive Fibonacci without memoisation, computing F(n), makes roughly how many calls?",
    options: ["O(n)", "O(n^2)", "O(phi^n) — exponential", "O(log n)"],
    answer: 2,
    explanation:
      "The call tree re-computes the same subproblems endlessly; the count grows with the golden ratio phi ≈ 1.618 to the n. Memoisation collapses it to O(n).",
  },
  {
    id: "process-thread",
    category: "Operating systems",
    prompt: "Which statement about processes vs threads is accurate?",
    options: [
      "Threads have their own isolated memory; processes share it",
      "Threads within a process share the address space; processes do not",
      "A process can only have one thread",
      "Context switching is always cheaper for processes",
    ],
    answer: 1,
    explanation:
      "Threads share heap and file descriptors, so one bad pointer can corrupt the whole process. Processes are isolated, at the cost of heavier IPC and switches.",
  },
  {
    id: "cap-theorem",
    category: "Distributed systems",
    prompt: "CAP says a distributed data store can guarantee at most two of Consistency, Availability, and what?",
    options: ["Atomicity", "Partition tolerance", "Durability", "Isolation"],
    answer: 1,
    explanation:
      "P is not optional in a networked system — partitions happen — so the real choice is C or A during a partition. PACELC extends this to the no-partition case (latency vs consistency).",
  },
  {
    id: "tls-cert-chain",
    category: "Security",
    prompt: "A browser validates a certificate chain up to a root it trusts. What breaks if the server omits the intermediate certificate?",
    options: [
      "Nothing; browsers always fetch missing intermediates",
      "Validation can fail because the path to a trusted root is incomplete",
      "The certificate is treated as self-signed",
      "The connection falls back to plaintext",
    ],
    answer: 1,
    explanation:
      "Some clients cache or AIA-fetch intermediates, but you cannot rely on it. Send the full chain from leaf to (but not including) the root.",
  },
  {
    id: "index-btree",
    category: "Databases",
    prompt: "Why does a B-tree index speed up `WHERE email = ?` but a `LIKE '%foo%'` query not at all?",
    options: [
      "LIKE is not supported by indexes",
      "A leading wildcard cannot seek a sorted structure; it forces a scan",
      "Indexes only cover numeric columns",
      "The planner ignores string comparisons",
    ],
    answer: 1,
    explanation:
      "B-trees seek by ordered prefix. `=` and `LIKE 'foo%'` give a usable prefix; a leading `%` removes it, so every leaf must be visited. Full-text indexes solve this differently.",
  },
  {
    id: "event-loop",
    category: "Node.js",
    prompt: "In Node, what happens if you run a tight CPU-bound loop on the main thread?",
    options: [
      "It is offloaded to the thread pool automatically",
      "Timers and I/O callbacks stall until the loop yields",
      "The process throws and restarts",
      "Nothing; the event loop preempts it",
    ],
    answer: 1,
    explanation:
      "JavaScript runs on one thread and the event loop is cooperative. CPU-heavy work belongs in worker_threads or a native helper, otherwise your health check times out while you compute.",
  },
  {
    id: "idempotency",
    category: "API design",
    prompt: "Why should a payment API key retried requests by an idempotency key?",
    options: [
      "To make responses smaller",
      "So a client retry after a timeout cannot charge twice",
      "To allow caching with CDN",
      "To hide rate limits",
    ],
    answer: 1,
    explanation:
      "A timeout is ambiguous: the server may have completed the work. An idempotency key lets the server recognise the replay and return the original result instead of duplicating the side effect.",
  },
  {
    id: "dns-ttl",
    category: "Networking",
    prompt: "You lower a record's TTL an hour before a migration. Why?",
    options: [
      "TTL controls encryption strength",
      "So resolvers cache the old address for less time and follow the change quickly",
      "Higher TTLs break HTTP",
      "TTL decides which MX wins",
    ],
    answer: 1,
    explanation:
      "Cached records live until their TTL expires, so a long TTL means users keep hitting the old IP after you cut over. Shorten it ahead of time, raise it again afterwards.",
  },
  {
    id: "regex-backtracking",
    category: "Security",
    prompt: "A regex like `(a+)+b` against 'aaaaaaaac' can hang a server. What is this called?",
    options: ["Catastrophic backtracking (ReDoS)", "Collision attack", "Padding oracle", "Prototype pollution"],
    answer: 0,
    explanation:
      "Nested quantifiers create exponentially many ways to partition the input. When the match fails, the engine tries them all. Mitigations: atomic groups/possessive quantifiers, linear-time engines, or timeouts.",
  },
  {
    id: "transaction-isolation",
    category: "Databases",
    prompt: "Which anomaly does the REPEATABLE READ isolation level prevent but READ COMMITTED does not?",
    options: ["Dirty read", "Non-repeatable read", "Lost update", "Deadlock"],
    answer: 1,
    explanation:
      "Under READ COMMITTED a re-read inside a transaction can see another committed update, so the same query returns different rows. REPEATABLE READ pins the snapshot. (Phantoms need SERIALIZABLE or gap locks.)",
  },
];

export default QUIZ_BANK;
