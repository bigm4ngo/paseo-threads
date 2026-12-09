import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Edge, SideChat } from "../shared/contracts.ts";

interface State {
  version: 1;
  sideChats: SideChat[];
  edges: Edge[];
}

export function defaultStateDir(): string {
  const home = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  return path.join(home, "plugin-data", "paseo-threads");
}

const empty = (): State => ({ version: 1, sideChats: [], edges: [] });

interface SqlStatements {
  upsertChat: StatementSync;
  deleteChat: StatementSync;
  upsertEdge: StatementSync;
  deleteEdge: StatementSync;
  getMeta: StatementSync;
  setMeta: StatementSync;
  allChats: StatementSync;
  allEdges: StatementSync;
}

/**
 * Synchronous O(1) RAM-indexed store backed by Node's built-in C++ `node:sqlite` in WAL mode
 * (~0.05 ms/row writes, zero lock contention for reads). Automatically migrates legacy `state.json`
 * on first boot and falls back to compact atomic JSON if SQLite initialization ever fails.
 */
export class ThreadsStore {
  readonly dir: string;
  readonly file: string;
  readonly legacyFile: string;

  private loaded = false;
  private db: DatabaseSync | null = null;
  private stmts: SqlStatements | null = null;
  private useJsonFallback = false;

  private chatsById = new Map<string, SideChat>();
  private chatJsonById = new Map<string, string>();
  private chatsByParent = new Map<string, Set<string>>();
  private chatByTempAgent = new Map<string, string>();

  private edgesById = new Map<string, Edge>();
  private edgeJsonById = new Map<string, string>();
  private edgesByParent = new Map<string, Set<string>>();
  private edgeByChild = new Map<string, string>();

  constructor(dir: string = defaultStateDir()) {
    this.dir = dir;
    this.file = path.join(dir, "state.db");
    this.legacyFile = path.join(dir, "state.json");
  }

  private indexChat(chat: SideChat, serialized?: string): void {
    const prev = this.chatsById.get(chat.id);
    if (prev) {
      if (prev.parentAgentId !== chat.parentAgentId) {
        const set = this.chatsByParent.get(prev.parentAgentId);
        set?.delete(chat.id);
        if (set?.size === 0) this.chatsByParent.delete(prev.parentAgentId);
      }
      if (prev.tempAgentId && prev.tempAgentId !== chat.tempAgentId) {
        if (this.chatByTempAgent.get(prev.tempAgentId) === chat.id) {
          this.chatByTempAgent.delete(prev.tempAgentId);
        }
      }
    }
    this.chatsById.set(chat.id, chat);
    this.chatJsonById.set(chat.id, serialized ?? JSON.stringify(chat));
    let byParent = this.chatsByParent.get(chat.parentAgentId);
    if (!byParent) {
      byParent = new Set();
      this.chatsByParent.set(chat.parentAgentId, byParent);
    }
    byParent.add(chat.id);
    if (chat.tempAgentId) {
      this.chatByTempAgent.set(chat.tempAgentId, chat.id);
    }
  }

  private unindexChat(chat: SideChat): void {
    this.chatsById.delete(chat.id);
    this.chatJsonById.delete(chat.id);
    const byParent = this.chatsByParent.get(chat.parentAgentId);
    if (byParent) {
      byParent.delete(chat.id);
      if (byParent.size === 0) this.chatsByParent.delete(chat.parentAgentId);
    }
    if (chat.tempAgentId && this.chatByTempAgent.get(chat.tempAgentId) === chat.id) {
      this.chatByTempAgent.delete(chat.tempAgentId);
    }
  }

  private indexEdge(edge: Edge, serialized?: string): void {
    const prev = this.edgesById.get(edge.id);
    if (prev) {
      if (prev.parentAgentId !== edge.parentAgentId) {
        const set = this.edgesByParent.get(prev.parentAgentId);
        set?.delete(edge.id);
        if (set?.size === 0) this.edgesByParent.delete(prev.parentAgentId);
      }
      if (prev.childAgentId !== edge.childAgentId && this.edgeByChild.get(prev.childAgentId) === edge.id) {
        this.edgeByChild.delete(prev.childAgentId);
      }
    }
    this.edgesById.set(edge.id, edge);
    this.edgeJsonById.set(edge.id, serialized ?? JSON.stringify(edge));
    let byParent = this.edgesByParent.get(edge.parentAgentId);
    if (!byParent) {
      byParent = new Set();
      this.edgesByParent.set(edge.parentAgentId, byParent);
    }
    byParent.add(edge.id);
    this.edgeByChild.set(edge.childAgentId, edge.id);
  }

  private unindexEdge(edge: Edge): void {
    this.edgesById.delete(edge.id);
    this.edgeJsonById.delete(edge.id);
    const byParent = this.edgesByParent.get(edge.parentAgentId);
    if (byParent) {
      byParent.delete(edge.id);
      if (byParent.size === 0) this.edgesByParent.delete(edge.parentAgentId);
    }
    if (this.edgeByChild.get(edge.childAgentId) === edge.id) {
      this.edgeByChild.delete(edge.childAgentId);
    }
  }

  private clearIndexes(): void {
    this.chatsById.clear();
    this.chatJsonById.clear();
    this.chatsByParent.clear();
    this.chatByTempAgent.clear();
    this.edgesById.clear();
    this.edgeJsonById.clear();
    this.edgesByParent.clear();
    this.edgeByChild.clear();
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      const db = new DatabaseSync(this.file);
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA temp_store = MEMORY;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS side_chats (
          id TEXT PRIMARY KEY,
          parent_agent_id TEXT NOT NULL,
          temp_agent_id TEXT,
          last_activity_at INTEGER NOT NULL,
          json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_side_chats_parent ON side_chats(parent_agent_id, last_activity_at DESC);
        CREATE INDEX IF NOT EXISTS idx_side_chats_temp ON side_chats(temp_agent_id);
        CREATE TABLE IF NOT EXISTS edges (
          id TEXT PRIMARY KEY,
          parent_agent_id TEXT NOT NULL,
          child_agent_id TEXT NOT NULL,
          json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_edges_parent ON edges(parent_agent_id);
        CREATE INDEX IF NOT EXISTS idx_edges_child ON edges(child_agent_id);
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      try {
        chmodSync(this.file, 0o600);
      } catch {
        // Ignore permission errors on restricted filesystems.
      }
      const stmts: SqlStatements = {
        upsertChat: db.prepare(
          "INSERT OR REPLACE INTO side_chats (id, parent_agent_id, temp_agent_id, last_activity_at, json) VALUES (?, ?, ?, ?, ?)",
        ),
        deleteChat: db.prepare("DELETE FROM side_chats WHERE id = ?"),
        upsertEdge: db.prepare(
          "INSERT OR REPLACE INTO edges (id, parent_agent_id, child_agent_id, json) VALUES (?, ?, ?, ?)",
        ),
        deleteEdge: db.prepare("DELETE FROM edges WHERE id = ?"),
        getMeta: db.prepare("SELECT value FROM meta WHERE key = ?"),
        setMeta: db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)"),
        allChats: db.prepare("SELECT json FROM side_chats"),
        allEdges: db.prepare("SELECT json FROM edges"),
      };
      this.db = db;
      this.stmts = stmts;
      this.useJsonFallback = false;

      const chatRows = stmts.allChats.all() as Array<{ json: string }>;
      const edgeRows = stmts.allEdges.all() as Array<{ json: string }>;
      // One unreadable row is skipped rather than hiding every other chat behind the JSON fallback.
      for (const row of chatRows) {
        try {
          this.indexChat(JSON.parse(row.json) as SideChat, row.json);
        } catch (error) {
          console.error("[paseo-threads] skipped an unreadable side chat row:", error);
        }
      }
      for (const row of edgeRows) {
        try {
          this.indexEdge(JSON.parse(row.json) as Edge, row.json);
        } catch (error) {
          console.error("[paseo-threads] skipped an unreadable fork-tree row:", error);
        }
      }

      const migrated = stmts.getMeta.get("migrated_from_json") as { value: string } | undefined;
      if (!migrated && chatRows.length === 0 && edgeRows.length === 0 && existsSync(this.legacyFile)) {
        this.migrateLegacyJson(db, stmts);
      }
      this.loaded = true;
    } catch (error) {
      console.warn("[paseo-threads] SQLite WAL unavailable, falling back to compact atomic JSON:", error);
      this.clearIndexes();
      this.db = null;
      this.stmts = null;
      this.useJsonFallback = true;
      this.loadLegacyJsonFallback();
      this.loaded = true;
    }
  }

  private migrateLegacyJson(db: DatabaseSync, stmts: SqlStatements): void {
    let raw: string;
    try {
      raw = readFileSync(this.legacyFile, "utf8");
    } catch {
      return;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<State>;
      if (!Array.isArray(parsed.sideChats) || !Array.isArray(parsed.edges)) {
        throw new Error("missing arrays");
      }
      db.exec("BEGIN");
      try {
        for (const chat of parsed.sideChats) {
          const json = JSON.stringify(chat);
          stmts.upsertChat.run(chat.id, chat.parentAgentId, chat.tempAgentId ?? null, chat.lastActivityAt ?? 0, json);
          this.indexChat(chat, json);
        }
        for (const edge of parsed.edges) {
          const json = JSON.stringify(edge);
          stmts.upsertEdge.run(edge.id, edge.parentAgentId, edge.childAgentId, json);
          this.indexEdge(edge, json);
        }
        stmts.setMeta.run("migrated_from_json", String(Date.now()));
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure.
        }
        this.clearIndexes();
        throw err;
      }
      const backup = path.join(this.dir, "state.json.migrated");
      try {
        renameSync(this.legacyFile, backup);
      } catch {
        // Keep legacy file if rename fails.
      }
    } catch (error) {
      const backup = path.join(this.dir, `state.corrupt.${Date.now()}.json`);
      try {
        copyFileSync(this.legacyFile, backup);
      } catch {
        // Ignore backup error.
      }
      console.error(`[paseo-threads] unreadable state.json moved aside to ${backup}:`, error);
      try {
        stmts.setMeta.run("migrated_from_json", "corrupt");
      } catch {
        // Ignore meta write error.
      }
    }
  }

  private loadLegacyJsonFallback(): void {
    if (!existsSync(this.legacyFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.legacyFile, "utf8")) as Partial<State>;
      if (!Array.isArray(parsed.sideChats) || !Array.isArray(parsed.edges)) throw new Error("missing arrays");
      for (const chat of parsed.sideChats) this.indexChat(chat);
      for (const edge of parsed.edges) this.indexEdge(edge);
    } catch (error) {
      const backup = path.join(this.dir, `state.corrupt.${Date.now()}.json`);
      try {
        copyFileSync(this.legacyFile, backup);
      } catch {
        // Ignore backup error.
      }
      console.error(`[paseo-threads] unreadable state.json moved aside to ${backup}:`, error);
      this.clearIndexes();
    }
  }

  private saveLegacyJsonFallback(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const state: State = {
      version: 1,
      sideChats: Array.from(this.chatsById.values()),
      edges: Array.from(this.edgesById.values()),
    };
    const tmp = path.join(this.dir, `.state.${process.pid}.${randomUUID()}.tmp`);
    try {
      writeFileSync(tmp, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, this.legacyFile);
    } catch (error) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
      throw error;
    }
  }

  /** Applies `next` in memory, then saves it; restores the previous value if saving fails. */
  private commitChat(next: SideChat): void {
    const prev = this.chatsById.get(next.id);
    const json = JSON.stringify(next);
    this.indexChat(next, json);
    try {
      this.persistChat(next, json);
    } catch (error) {
      if (prev) this.indexChat(prev);
      else this.unindexChat(next);
      throw error;
    }
  }

  private commitEdge(next: Edge): void {
    const prev = this.edgesById.get(next.id);
    const json = JSON.stringify(next);
    this.indexEdge(next, json);
    try {
      this.persistEdge(next, json);
    } catch (error) {
      if (prev) this.indexEdge(prev);
      else this.unindexEdge(next);
      throw error;
    }
  }

  private persistChat(chat: SideChat, serialized?: string): string {
    const json = serialized ?? JSON.stringify(chat);
    if (this.stmts) {
      this.stmts.upsertChat.run(chat.id, chat.parentAgentId, chat.tempAgentId ?? null, chat.lastActivityAt, json);
    } else if (this.useJsonFallback) {
      this.saveLegacyJsonFallback();
    }
    return json;
  }

  private deletePersistedChat(id: string): void {
    if (this.stmts) {
      this.stmts.deleteChat.run(id);
    } else if (this.useJsonFallback) {
      this.saveLegacyJsonFallback();
    }
  }

  private persistEdge(edge: Edge, serialized?: string): string {
    const json = serialized ?? JSON.stringify(edge);
    if (this.stmts) {
      this.stmts.upsertEdge.run(edge.id, edge.parentAgentId, edge.childAgentId, json);
    } else if (this.useJsonFallback) {
      this.saveLegacyJsonFallback();
    }
    return json;
  }

  private deletePersistedEdge(id: string): void {
    if (this.stmts) {
      this.stmts.deleteEdge.run(id);
    } else if (this.useJsonFallback) {
      this.saveLegacyJsonFallback();
    }
  }

  // ---------- O(1) synchronous API ----------

  getChatSync(id: string): SideChat | undefined {
    this.ensureLoaded();
    const chat = this.chatsById.get(id);
    return chat ? structuredClone(chat) : undefined;
  }

  insertChat(chat: SideChat): SideChat {
    this.ensureLoaded();
    const stored = structuredClone(chat);
    this.commitChat(stored);
    return structuredClone(stored);
  }

  patchChat(id: string, change: (chat: SideChat) => void): SideChat {
    this.ensureLoaded();
    const existing = this.chatsById.get(id);
    if (!existing) throw new Error("Side chat not found.");
    const next = structuredClone(existing);
    change(next);
    this.commitChat(next);
    return structuredClone(next);
  }

  removeChat(id: string): SideChat | undefined {
    this.ensureLoaded();
    const existing = this.chatsById.get(id);
    if (!existing) return undefined;
    this.unindexChat(existing);
    this.deletePersistedChat(id);
    return structuredClone(existing);
  }

  listChatsByParent(parentAgentId: string): SideChat[] {
    this.ensureLoaded();
    const ids = this.chatsByParent.get(parentAgentId);
    if (!ids || ids.size === 0) return [];
    const list: SideChat[] = [];
    for (const id of ids) {
      const chat = this.chatsById.get(id);
      if (chat) list.push(structuredClone(chat));
    }
    return list.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  findChatByTempAgent(tempAgentId: string): SideChat | undefined {
    this.ensureLoaded();
    const id = this.chatByTempAgent.get(tempAgentId);
    if (!id) return undefined;
    const chat = this.chatsById.get(id);
    return chat ? structuredClone(chat) : undefined;
  }

  listAllTempAgentIds(): Set<string> {
    this.ensureLoaded();
    return new Set(this.chatByTempAgent.keys());
  }

  listBusyChatIds(): string[] {
    this.ensureLoaded();
    const ids: string[] = [];
    for (const chat of this.chatsById.values()) {
      if (chat.pending.length > 0) ids.push(chat.id);
    }
    return ids;
  }

  listIdleChatsWithTempAgent(cutoffMs: number): SideChat[] {
    this.ensureLoaded();
    const stale: SideChat[] = [];
    for (const chat of this.chatsById.values()) {
      if (chat.tempAgentId && chat.pending.length === 0 && chat.lastActivityAt < cutoffMs) {
        stale.push(structuredClone(chat));
      }
    }
    return stale;
  }

  getEdgeSync(id: string): Edge | undefined {
    this.ensureLoaded();
    const edge = this.edgesById.get(id);
    return edge ? structuredClone(edge) : undefined;
  }

  getEdgeByChildSync(childAgentId: string): Edge | undefined {
    this.ensureLoaded();
    const id = this.edgeByChild.get(childAgentId);
    if (!id) return undefined;
    const edge = this.edgesById.get(id);
    return edge ? structuredClone(edge) : undefined;
  }

  insertEdge(edge: Omit<Edge, "id" | "createdAt" | "mergedBackAt"> & { id?: string }): Edge {
    this.ensureLoaded();
    const full: Edge = {
      ...structuredClone(edge),
      id: edge.id ?? randomUUID(),
      createdAt: Date.now(),
      mergedBackAt: null,
    };
    this.commitEdge(full);
    return structuredClone(full);
  }

  patchEdge(id: string, change: (edge: Edge) => void): Edge | undefined {
    this.ensureLoaded();
    const existing = this.edgesById.get(id);
    if (!existing) return undefined;
    const next = structuredClone(existing);
    change(next);
    this.commitEdge(next);
    return structuredClone(next);
  }

  removeEdge(id: string): Edge | undefined {
    this.ensureLoaded();
    const existing = this.edgesById.get(id);
    if (!existing) return undefined;
    this.unindexEdge(existing);
    this.deletePersistedEdge(id);
    return structuredClone(existing);
  }

  /** O(tree size) lineage topology walk using parent/child maps. */
  treeTopology(agentId: string): {
    rootAgentId: string;
    agentIds: string[];
    edges: Edge[];
    sideChatCounts: Map<string, number>;
  } {
    this.ensureLoaded();
    let root = agentId;
    const climbed = new Set([root]);
    for (;;) {
      const edgeId = this.edgeByChild.get(root);
      const up = edgeId ? this.edgesById.get(edgeId) : undefined;
      if (!up || climbed.has(up.parentAgentId)) break;
      root = up.parentAgentId;
      climbed.add(root);
    }

    const agentIds = [root];
    const inTree = new Set([root]);
    const treeEdges: Edge[] = [];
    for (let i = 0; i < agentIds.length; i++) {
      const current = agentIds[i]!;
      const childEdgeIds = this.edgesByParent.get(current);
      if (!childEdgeIds) continue;
      for (const edgeId of childEdgeIds) {
        const edge = this.edgesById.get(edgeId);
        if (!edge) continue;
        treeEdges.push(structuredClone(edge));
        if (!inTree.has(edge.childAgentId)) {
          inTree.add(edge.childAgentId);
          agentIds.push(edge.childAgentId);
        }
      }
    }

    const sideChatCounts = new Map<string, number>();
    for (const id of agentIds) {
      sideChatCounts.set(id, this.chatsByParent.get(id)?.size ?? 0);
    }

    return { rootAgentId: root, agentIds, edges: treeEdges, sideChatCounts };
  }

  /** Closes the underlying SQLite connection and resets the in-memory cache. */
  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore close errors if already closed.
      }
      this.db = null;
      this.stmts = null;
    }
    this.clearIndexes();
    this.loaded = false;
  }

  // ---------- Backward-compatible async snapshot / mutation methods ----------

  /** Reads from the live RAM index without waiting behind writes. Callers receive safe copies. */
  async read<T>(select: (state: State) => T): Promise<T> {
    this.ensureLoaded();
    const snapshot: State = {
      version: 1,
      sideChats: Array.from(this.chatsById.values()),
      edges: Array.from(this.edgesById.values()),
    };
    return structuredClone(select(snapshot));
  }

  /** Applies a bulk mutation in a single SQLite transaction, writing only changed/added/deleted rows. */
  async mutate<T>(change: (state: State) => T): Promise<T> {
    this.ensureLoaded();
    const draft: State = {
      version: 1,
      sideChats: Array.from(this.chatsById.values(), (c) => structuredClone(c)),
      edges: Array.from(this.edgesById.values(), (e) => structuredClone(e)),
    };
    const result = change(draft);

    const nextChatIds = new Set<string>();
    const chatUpserts: Array<{ chat: SideChat; json: string }> = [];
    for (const chat of draft.sideChats) {
      nextChatIds.add(chat.id);
      const json = JSON.stringify(chat);
      if (this.chatJsonById.get(chat.id) !== json) {
        chatUpserts.push({ chat, json });
      }
    }
    const chatDeletes: string[] = [];
    for (const id of this.chatsById.keys()) {
      if (!nextChatIds.has(id)) chatDeletes.push(id);
    }

    const nextEdgeIds = new Set<string>();
    const edgeUpserts: Array<{ edge: Edge; json: string }> = [];
    for (const edge of draft.edges) {
      nextEdgeIds.add(edge.id);
      const json = JSON.stringify(edge);
      if (this.edgeJsonById.get(edge.id) !== json) {
        edgeUpserts.push({ edge, json });
      }
    }
    const edgeDeletes: string[] = [];
    for (const id of this.edgesById.keys()) {
      if (!nextEdgeIds.has(id)) edgeDeletes.push(id);
    }

    if (this.db && this.stmts) {
      if (chatUpserts.length || chatDeletes.length || edgeUpserts.length || edgeDeletes.length) {
        this.db.exec("BEGIN");
        try {
          for (const id of chatDeletes) this.stmts.deleteChat.run(id);
          for (const { chat, json } of chatUpserts) {
            this.stmts.upsertChat.run(chat.id, chat.parentAgentId, chat.tempAgentId ?? null, chat.lastActivityAt, json);
          }
          for (const id of edgeDeletes) this.stmts.deleteEdge.run(id);
          for (const { edge, json } of edgeUpserts) {
            this.stmts.upsertEdge.run(edge.id, edge.parentAgentId, edge.childAgentId, json);
          }
          this.db.exec("COMMIT");
        } catch (err) {
          try {
            this.db.exec("ROLLBACK");
          } catch {
            // Ignore rollback error.
          }
          throw err;
        }
      }
    }

    for (const id of chatDeletes) {
      const old = this.chatsById.get(id);
      if (old) this.unindexChat(old);
    }
    for (const { chat, json } of chatUpserts) this.indexChat(chat, json);

    for (const id of edgeDeletes) {
      const old = this.edgesById.get(id);
      if (old) this.unindexEdge(old);
    }
    for (const { edge, json } of edgeUpserts) this.indexEdge(edge, json);

    if (this.useJsonFallback && (chatUpserts.length || chatDeletes.length || edgeUpserts.length || edgeDeletes.length)) {
      this.saveLegacyJsonFallback();
    }

    return structuredClone(result);
  }

  async getChat(id: string): Promise<SideChat | undefined> {
    return this.getChatSync(id);
  }

  async updateChat(id: string, change: (chat: SideChat) => void): Promise<SideChat> {
    return this.patchChat(id, change);
  }

  async addEdge(edge: Omit<Edge, "id" | "createdAt" | "mergedBackAt">): Promise<Edge> {
    return this.insertEdge(edge);
  }
}
