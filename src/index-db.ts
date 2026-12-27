import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { fail, type CompileMode, type ConversionManifest } from './ir/types.ts';

export interface ImportRecord {
  readonly id: string;
  readonly sourceAgent: string;
  readonly sourceSessionId: string;
  readonly sourcePath: string;
  readonly sourceHash: string;
  readonly dshSessionId: string;
  readonly workspaceId: string;
  readonly workspacePath: string;
  readonly mode: CompileMode;
  readonly requestId: string | null;
  readonly manifest: ConversionManifest;
  readonly importedAt: number;
  readonly lineageId?: string;
  readonly repositoryId?: string | null;
  readonly relativePath?: string | null;
  readonly revisionHash?: string | null;
  readonly commitSha?: string | null;
}

export interface CustomRootRecord {
  readonly id: string;
  readonly agentId: string;
  readonly path: string;
  readonly addedAt: number;
}

export interface RelayConfigRecord {
  readonly remoteUrl: string;
  readonly mirrorDir: string;
  readonly requirePrivateCheck: boolean;
  readonly repositoryId: string;
  readonly declaredAt: number | null;
  readonly updatedAt: number;
}

export interface SaveRelayConfigInput {
  readonly remoteUrl: string;
  readonly mirrorDir: string;
  readonly requirePrivateCheck?: boolean;
  readonly repositoryId?: string;
  readonly declaredAt?: number | null;
}

export interface RecordImportInput {
  readonly sourceAgent: string;
  readonly sourceSessionId: string;
  readonly sourcePath: string;
  readonly sourceHash: string;
  readonly dshSessionId: string;
  readonly workspaceId: string;
  readonly workspacePath: string;
  readonly mode: CompileMode;
  readonly requestId?: string;
  readonly manifest: ConversionManifest;
  readonly importedAt?: number;
  readonly lineageId?: string;
  readonly repositoryId?: string;
  readonly relativePath?: string;
  readonly revisionHash?: string;
  readonly commitSha?: string;
}

/**
 * Plugin-owned SQLite index storing import provenance, deduplication keys,
 * custom root directories, and GitHub relay configuration. Never modifies third-party data.
 */
export class IndexDb {
  private readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath: string) {
    if (!dbPath || (dbPath !== ':memory:' && !isAbsolute(dbPath))) {
      fail('invalid', `IndexDb path must be absolute or ":memory:", got "${dbPath}"`);
    }
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      const dir = dirname(dbPath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      try {
        chmodSync(dbPath, 0o600);
      } catch {
        // best-effort permission hardening
      }
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS imports (
        id TEXT PRIMARY KEY,
        source_agent TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        source_path TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        dsh_session_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        mode TEXT NOT NULL,
        request_id TEXT,
        manifest_json TEXT NOT NULL,
        imported_at INTEGER NOT NULL,
        repository_id TEXT,
        relative_path TEXT,
        revision_hash TEXT,
        commit_sha TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_imports_source ON imports (source_agent, source_session_id);
      CREATE INDEX IF NOT EXISTS idx_imports_request ON imports (request_id);
      CREATE INDEX IF NOT EXISTS idx_imports_history ON imports (imported_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS custom_roots (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        path TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        UNIQUE(agent_id, path)
      );
      CREATE TABLE IF NOT EXISTS relay_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        remote_url TEXT NOT NULL,
        mirror_dir TEXT NOT NULL,
        require_private_check INTEGER NOT NULL DEFAULT 1,
        repository_id TEXT NOT NULL DEFAULT '',
        declared_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sharing_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sharing_copies (
        id TEXT PRIMARY KEY, lineage_id TEXT NOT NULL, parent_id TEXT,
        mode TEXT NOT NULL, base_hash TEXT NOT NULL, document_json TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
    `);
    const relayColumns = this.db.prepare('PRAGMA table_info(relay_config)').all() as Array<{ name?: unknown }>;
    if (!relayColumns.some(column => column.name === 'repository_id')) this.db.exec('ALTER TABLE relay_config ADD COLUMN repository_id TEXT NOT NULL DEFAULT \'\'');
    if (!relayColumns.some(column => column.name === 'declared_at')) this.db.exec('ALTER TABLE relay_config ADD COLUMN declared_at INTEGER');
    const columns = this.db.prepare('PRAGMA table_info(imports)').all();
    const hasColumn = (name: string) => columns.some(column => column.name === name);
    if (!columns.some(column => column.name === 'lineage_id')) this.db.exec('ALTER TABLE imports ADD COLUMN lineage_id TEXT');
    if (!hasColumn('repository_id')) this.db.exec('ALTER TABLE imports ADD COLUMN repository_id TEXT');
    if (!hasColumn('relative_path')) this.db.exec('ALTER TABLE imports ADD COLUMN relative_path TEXT');
    if (!hasColumn('revision_hash')) this.db.exec('ALTER TABLE imports ADD COLUMN revision_hash TEXT');
    if (!hasColumn('commit_sha')) this.db.exec('ALTER TABLE imports ADD COLUMN commit_sha TEXT');
  }

  private rowToImport(row: Record<string, unknown>): ImportRecord {
    return {
      id: String(row.id),
      sourceAgent: String(row.source_agent),
      sourceSessionId: String(row.source_session_id),
      sourcePath: String(row.source_path),
      sourceHash: String(row.source_hash),
      dshSessionId: String(row.dsh_session_id),
      workspaceId: String(row.workspace_id),
      workspacePath: String(row.workspace_path),
      mode: String(row.mode) as CompileMode,
      requestId: row.request_id ? String(row.request_id) : null,
      manifest: JSON.parse(String(row.manifest_json)) as ConversionManifest,
      importedAt: Number(row.imported_at),
      lineageId: row.lineage_id ? String(row.lineage_id) : undefined,
      repositoryId: row.repository_id == null ? null : String(row.repository_id),
      relativePath: row.relative_path == null ? null : String(row.relative_path),
      revisionHash: row.revision_hash == null ? null : String(row.revision_hash),
      commitSha: row.commit_sha == null ? null : String(row.commit_sha),
    };
  }

  findImport(sourceAgent: string, sourceSessionId: string, lineageId?: string, sourcePath?: string): ImportRecord | undefined {
    if (lineageId) {
      const row = this.db.prepare('SELECT * FROM imports WHERE lineage_id=? ORDER BY imported_at DESC, rowid DESC LIMIT 1').get(lineageId) as Record<string, unknown> | undefined;
      return row ? this.rowToImport(row) : undefined;
    }
    if (sourcePath) {
      const row = this.db.prepare('SELECT * FROM imports WHERE source_agent=? AND source_session_id=? AND source_path=? ORDER BY imported_at DESC, rowid DESC LIMIT 1').get(sourceAgent, sourceSessionId, sourcePath) as Record<string, unknown> | undefined;
      return row ? this.rowToImport(row) : undefined;
    }
    const stmt = this.db.prepare(
      `SELECT * FROM imports WHERE source_agent = ? AND source_session_id = ? ORDER BY imported_at DESC LIMIT 1`,
    );
    const row = stmt.get(sourceAgent, sourceSessionId) as Record<string, unknown> | undefined;
    return row ? this.rowToImport(row) : undefined;
  }

  findImportBySessionId(sourceSessionId: string): ImportRecord | undefined {
    if (!sourceSessionId) return undefined;
    const stmt = this.db.prepare(
      `SELECT * FROM imports WHERE source_session_id = ? ORDER BY imported_at DESC LIMIT 1`,
    );
    const row = stmt.get(sourceSessionId) as Record<string, unknown> | undefined;
    return row ? this.rowToImport(row) : undefined;
  }

  findByRequestId(requestId: string): ImportRecord | undefined {
    if (!requestId) return undefined;
    const stmt = this.db.prepare(`SELECT * FROM imports WHERE request_id = ? LIMIT 1`);
    const row = stmt.get(requestId) as Record<string, unknown> | undefined;
    return row ? this.rowToImport(row) : undefined;
  }

  recordImport(input: RecordImportInput): ImportRecord {
    const id = randomUUID();
    const importedAt = input.importedAt ?? Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO imports (
        id, source_agent, source_session_id, source_path, source_hash,
        dsh_session_id, workspace_id, workspace_path, mode, request_id,
        manifest_json, imported_at, lineage_id, repository_id, relative_path, revision_hash, commit_sha
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      id,
      input.sourceAgent,
      input.sourceSessionId,
      input.sourcePath,
      input.sourceHash,
      input.dshSessionId,
      input.workspaceId,
      input.workspacePath,
      input.mode,
      input.requestId ?? null,
      JSON.stringify(input.manifest),
      importedAt,
      input.lineageId ?? null,
      input.repositoryId ?? null,
      input.relativePath ?? null,
      input.revisionHash ?? null,
      input.commitSha ?? null,
    );
    return {
      id,
      sourceAgent: input.sourceAgent,
      sourceSessionId: input.sourceSessionId,
      sourcePath: input.sourcePath,
      sourceHash: input.sourceHash,
      dshSessionId: input.dshSessionId,
      workspaceId: input.workspaceId,
      workspacePath: input.workspacePath,
      mode: input.mode,
      requestId: input.requestId ?? null,
      manifest: input.manifest,
      importedAt,
      lineageId: input.lineageId,
      repositoryId: input.repositoryId ?? null,
      relativePath: input.relativePath ?? null,
      revisionHash: input.revisionHash ?? null,
      commitSha: input.commitSha ?? null,
    };
  }

  findImportByDshSessionId(dshSessionId: string): ImportRecord | undefined {
    if (!dshSessionId) return undefined;
    const stmt = this.db.prepare(
      `SELECT * FROM imports WHERE dsh_session_id = ? ORDER BY imported_at DESC LIMIT 1`,
    );
    const row = stmt.get(dshSessionId) as Record<string, unknown> | undefined;
    return row ? this.rowToImport(row) : undefined;
  }

  deleteImportsByDshSessionId(dshSessionId: string): number {
    if (!dshSessionId) return 0;
    const info = this.db.prepare(`DELETE FROM imports WHERE dsh_session_id = ?`).run(dshSessionId);
    return Number(info.changes ?? 0);
  }

  listImports(limit = 500, offset = 0): ImportRecord[] {
    const stmt = this.db.prepare('SELECT * FROM imports ORDER BY imported_at DESC, id DESC LIMIT ? OFFSET ?');
    const rows = stmt.all(limit, offset);
    return rows.map((r) => this.rowToImport(r));
  }

  importPage(offset: number, limit: number, matches?: (
    agent: string, sessionId: string, sourcePath: string, workspacePath: string,
  ) => boolean): { records: ImportRecord[]; total: number } {
    if (!matches) {
      const total = Number(this.db.prepare('SELECT count(*) AS total FROM imports').get()!.total);
      return { total, records: this.listImports(limit, offset) };
    }
    // Display titles live only in the local session cache. Match lightweight
    // metadata across all history, loading manifests only for the requested page.
    const metadata = this.db.prepare(`
      SELECT id, source_agent, source_session_id, source_path, workspace_path
      FROM imports ORDER BY imported_at DESC, id DESC
    `);
    const byId = this.db.prepare('SELECT * FROM imports WHERE id = ?');
    const records: ImportRecord[] = [];
    let total = 0;
    for (const row of metadata.iterate()) {
      if (!matches(String(row.source_agent), String(row.source_session_id), String(row.source_path), String(row.workspace_path))) continue;
      if (total >= offset && records.length < limit) records.push(this.rowToImport(byId.get(row.id)!));
      total++;
    }
    return { total, records };
  }

  listCustomRoots(agentId?: string): CustomRootRecord[] {
    const stmt = agentId
      ? this.db.prepare(`SELECT * FROM custom_roots WHERE agent_id = ? ORDER BY added_at ASC`)
      : this.db.prepare(`SELECT * FROM custom_roots ORDER BY added_at ASC`);
    const rows = (agentId ? stmt.all(agentId) : stmt.all()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      agentId: String(r.agent_id),
      path: String(r.path),
      addedAt: Number(r.added_at),
    }));
  }

  getCustomRootsMap(): Record<string, string[]> {
    const map: Record<string, string[]> = {};
    for (const r of this.listCustomRoots()) {
      (map[r.agentId] ??= []).push(r.path);
    }
    return map;
  }

  addCustomRoot(agentId: string, rootPath: string): CustomRootRecord {
    if (!agentId || typeof agentId !== 'string') {
      fail('invalid', 'agentId is required');
    }
    if (!rootPath || typeof rootPath !== 'string' || rootPath.includes('\0') || !isAbsolute(rootPath)) {
      fail('invalid', 'Custom root path must be an absolute path without null bytes');
    }
    const normalized = resolve(rootPath);
    const id = randomUUID();
    const addedAt = Date.now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO custom_roots (id, agent_id, path, added_at) VALUES (?, ?, ?, ?)`,
      )
      .run(id, agentId, normalized, addedAt);

    const row = this.db
      .prepare(`SELECT * FROM custom_roots WHERE agent_id = ? AND path = ? LIMIT 1`)
      .get(agentId, normalized) as Record<string, unknown>;
    return {
      id: String(row.id),
      agentId: String(row.agent_id),
      path: String(row.path),
      addedAt: Number(row.added_at),
    };
  }

  removeCustomRoot(agentId: string, rootPath: string): boolean {
    const normalized = resolve(rootPath);
    const res = this.db
      .prepare(`DELETE FROM custom_roots WHERE agent_id = ? AND path = ?`)
      .run(agentId, normalized);
    return Number(res.changes) > 0;
  }

  getRelayConfig(): RelayConfigRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT remote_url, mirror_dir, require_private_check, repository_id, declared_at, updated_at FROM relay_config WHERE id = 1`,
      )
      .get() as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      remoteUrl: String(row.remote_url),
      mirrorDir: String(row.mirror_dir),
      requirePrivateCheck: Number(row.require_private_check) !== 0,
      repositoryId: String(row.repository_id ?? ''),
      declaredAt: row.declared_at == null ? null : Number(row.declared_at),
      updatedAt: Number(row.updated_at),
    };
  }

  saveRelayConfig(input: SaveRelayConfigInput): RelayConfigRecord {
    const remoteUrl = typeof input.remoteUrl === 'string' ? input.remoteUrl.trim() : '';
    if (!remoteUrl || remoteUrl.includes('\0')) {
      fail('invalid', 'Relay remoteUrl must be a non-empty string without null bytes');
    }
    const rawMirror = typeof input.mirrorDir === 'string' ? input.mirrorDir.trim() : '';
    if (!rawMirror || rawMirror.includes('\0') || !isAbsolute(rawMirror)) {
      fail('invalid', 'Relay mirrorDir must be an absolute path without null bytes');
    }
    const mirrorDir = resolve(rawMirror);
    const requirePrivateCheck = input.requirePrivateCheck !== false;
    const updatedAt = Date.now();

    this.db
      .prepare(`
        INSERT INTO relay_config (id, remote_url, mirror_dir, require_private_check, repository_id, declared_at, updated_at)
        VALUES (1, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          remote_url = excluded.remote_url,
          mirror_dir = excluded.mirror_dir,
          require_private_check = excluded.require_private_check,
          repository_id = excluded.repository_id,
          declared_at = excluded.declared_at,
          updated_at = excluded.updated_at
      `)
      .run(remoteUrl, mirrorDir, requirePrivateCheck ? 1 : 0, input.repositoryId ?? '', input.declaredAt ?? null, updatedAt);

    return {
      remoteUrl,
      mirrorDir,
      requirePrivateCheck,
      repositoryId: input.repositoryId ?? '',
      declaredAt: input.declaredAt ?? null,
      updatedAt,
    };
  }

  close(): void {
    this.db.close();
  }

  getMachine(): { id: string; name: string } {
    this.db.prepare('INSERT OR IGNORE INTO sharing_meta VALUES (?,?)').run('machine-id', randomUUID());
    this.db.prepare('INSERT OR IGNORE INTO sharing_meta VALUES (?,?)').run('machine-name', hostname());
    const read = (key: string) => String(this.db.prepare('SELECT value FROM sharing_meta WHERE key=?').get(key)!.value);
    return { id: read('machine-id'), name: read('machine-name') };
  }

  setMachineName(name: string): void {
    if (!name.trim() || name.length > 80) fail('invalid', 'Machine name must contain 1-80 characters');
    this.getMachine();
    this.db.prepare('UPDATE sharing_meta SET value=? WHERE key=?').run(name.trim(), 'machine-name');
  }

  saveCopy(id: string, lineageId: string, parentId: string | undefined, mode: string, baseHash: string, document: unknown): void {
    this.db.prepare(`INSERT INTO sharing_copies VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      base_hash=excluded.base_hash,document_json=excluded.document_json,updated_at=excluded.updated_at`).run(
      id, lineageId, parentId ?? null, mode, baseHash, JSON.stringify(document), Date.now());
  }

  listCopies(): Array<{ id: string; lineageId: string; parentId: string | null; mode: string; baseHash: string; document: any; updatedAt: number }> {
    return this.db.prepare('SELECT * FROM sharing_copies ORDER BY updated_at DESC').all().map(r => ({
      id: String(r.id), lineageId: String(r.lineage_id), parentId: r.parent_id ? String(r.parent_id) : null, mode: String(r.mode),
      baseHash: String(r.base_hash), document: JSON.parse(String(r.document_json)), updatedAt: Number(r.updated_at),
    }));
  }
}
