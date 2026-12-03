/**
 * Repository layer for RAG (retrieval-augmented generation) documents and chunks.
 *
 * Crawled pages are stored in `rag_document` (dedup by URL) and their text is
 * split into overlapping chunks in `rag_chunk`, backed by an FTS5 full-text
 * index (`rag_chunk_fts`) for keyword retrieval. No embedding model is used;
 * retrieval is pure BM25-style FTS5, which is fast, dependency-free, and
 * explainable.
 *
 * All writes run inside transactions. Reads use snapshot isolation from WAL.
 */

import type { Database } from "./index.ts";

export interface RagDocument {
  url: string;
  title: string;
  fetchedMs: number;
}

export interface RagChunk {
  id: number;
  url: string;
  chunkIndex: number;
  content: string;
  charStart: number;
  charEnd: number;
}

export interface RagSearchResult extends RagChunk {
  rank: number;
}

export class RagRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  /** Upsert a crawled document. Returns true if it was inserted or replaced. */
  upsertDocument(url: string, title: string, fetchedMs: number): boolean {
    return this.db.transaction(() => {
      this.db.raw
        .prepare(
          `INSERT INTO rag_document (url, title, fetched_ms)
           VALUES (?, ?, ?)
           ON CONFLICT(url) DO UPDATE SET title = excluded.title, fetched_ms = excluded.fetched_ms`,
        )
        .run(url, title, fetchedMs);
      return true;
    });
  }

  /** Remove a document and all its chunks. Returns true if a row was deleted. */
  removeDocument(url: string): boolean {
    const info = this.db.run(`DELETE FROM rag_document WHERE url = ?`, url);
    return info.changes > 0;
  }

  /** Insert chunks for a document. Existing chunks for that URL are replaced. */
  replaceChunks(
    url: string,
    chunks: Array<{ chunkIndex: number; content: string; charStart: number; charEnd: number }>,
  ): void {
    if (chunks.length === 0) return;
    this.db.transaction(() => {
      this.db.raw.prepare(`DELETE FROM rag_chunk WHERE url = ?`).run(url);
      const insert = this.db.raw.prepare(
        `INSERT INTO rag_chunk (url, chunk_index, content, char_start, char_end)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const chunk of chunks) {
        insert.run(url, chunk.chunkIndex, chunk.content, chunk.charStart, chunk.charEnd);
      }
    });
  }

  /** List all indexed documents, most recently fetched first. */
  listDocuments(): RagDocument[] {
    const rows = this.db.all<{ url: string; title: string; fetched_ms: number }>(
      `SELECT url, title, fetched_ms FROM rag_document ORDER BY fetched_ms DESC`,
    );
    return rows.map((row) => ({
      url: row.url,
      title: row.title,
      fetchedMs: row.fetched_ms,
    }));
  }

  /** Get a single document by URL. */
  getDocument(url: string): RagDocument | null {
    const row = this.db.get<{ url: string; title: string; fetched_ms: number }>(
      `SELECT url, title, fetched_ms FROM rag_document WHERE url = ?`,
      url,
    );
    if (!row) return null;
    return { url: row.url, title: row.title, fetchedMs: row.fetched_ms };
  }

  /** Full-text search over chunk content. Returns top results with match info. */
  searchChunks(query: string, limit: number): RagSearchResult[] {
    const sanitized = query
      .replace(/["*():\\\[\]^{}~@<>#$%+=/|?.,;!&`-]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (sanitized.length === 0) return [];

    const rows = this.db.all<{
      id: number;
      url: string;
      chunk_index: number;
      content: string;
      char_start: number;
      char_end: number;
      rank: number;
    }>(
      `SELECT c.id, c.url, c.chunk_index, c.content, c.char_start, c.char_end,
              bm25(rag_chunk_fts) AS rank
         FROM rag_chunk_fts
         JOIN rag_chunk c ON c.id = rag_chunk_fts.rowid
         WHERE rag_chunk_fts MATCH ?
         ORDER BY rank
         LIMIT ?`,
      sanitized,
      limit,
    );

    return rows.map((row) => ({
      id: row.id,
      url: row.url,
      chunkIndex: row.chunk_index,
      content: row.content,
      charStart: row.char_start,
      charEnd: row.char_end,
      rank: row.rank,
    }));
  }

  /** Count of indexed documents. */
  documentCount(): number {
    const row = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM rag_document`);
    return row?.n ?? 0;
  }

  /** Count of indexed chunks. */
  chunkCount(): number {
    const row = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM rag_chunk`);
    return row?.n ?? 0;
  }
}
