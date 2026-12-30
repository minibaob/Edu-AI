// EduAI 自托管适配服务：把 functions/router.mjs 跑在 Node + 本地 PostgreSQL 上。
// 业务逻辑零改动：db 实现与平台适配器相同的链式接口（from/select/eq/order/limit/range/
// insertIfAbsent/update/delete，返回 {data,error,count?}），storage 落本地磁盘，
// 签名上传/下载 URL 用 HMAC 令牌（/eduai/api/__storage__/<token>，本服务拦截处理）。
// 只监听 127.0.0.1:3002，nginx 反代 /eduai/api/ 到这里。
// 环境变量（同目录 .env，不进仓库）：DATABASE_URL / APP_ORIGIN / PORT / STORAGE_DIR /
// STORAGE_SECRET / PUBLIC_PREFIX（默认 /eduai）。
import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createApplication } from '../functions/router.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const env = {};
const envPath = join(HERE, '.env');
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)=(.*)\s*$/);
    if (m) env[m[1]] = m[2].trim();
  }
}
for (const [k, v] of Object.entries(env)) if (process.env[k] === undefined) process.env[k] = v;

const PORT = Number(process.env.PORT || 3002);
const ORIGIN = process.env.APP_ORIGIN || 'https://xiaoyingai.cloud';
const PREFIX = (process.env.PUBLIC_PREFIX || '/eduai').replace(/\/$/, '');
const STORAGE_DIR = resolve(process.env.STORAGE_DIR || '/opt/eduai/storage');
const STORAGE_SECRET = process.env.STORAGE_SECRET || '';
if (!process.env.DATABASE_URL || !STORAGE_SECRET) {
  console.error('DATABASE_URL / STORAGE_SECRET 未配置');
  process.exit(1);
}
mkdirSync(STORAGE_DIR, { recursive: true });

// timestamptz 以 ISO 字符串返回（与平台适配器 JSON 形状一致），date 原样字符串。
pg.types.setTypeParser(1184, (v) => (v ? v.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00') : v));
pg.types.setTypeParser(1114, (v) => (v ? v.replace(' ', 'T') : v));
pg.types.setTypeParser(20, (v) => Number(v));

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
const TABLES = new Set(['users', 'sessions', 'auth_limiter', 'universities', 'majors',
  'admission_scores', 'enrollment_plans', 'data_meta', 'resources', 'favorites',
  'assessment_results', 'assessments', 'wrong_questions', 'study_tasks']);
const IDENT = /^[a-z_][a-z0-9_]*$/;
const qident = (name) => {
  if (!IDENT.test(name)) throw new Error(`bad identifier: ${name}`);
  return `"${name}"`;
};
const colList = (columns) => {
  if (!columns || columns === '*') return '*';
  return columns.split(',').map((c) => qident(c.trim())).join(', ');
};
const bindValue = (v) => (v !== null && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v);

class Query {
  constructor(table, op, values, onConflict) {
    if (!TABLES.has(table)) throw new Error(`unknown table: ${table}`);
    this.table = table;
    this.op = op;
    this.values = values;
    this.onConflict = onConflict;
    this.columns = '*';
    this.filters = [];
    this.orders = [];
    this.max = null;
    this.offset = 0;
    this.countExact = false;
    this.execution = null;
  }
  eq(key, value) { this.filters.push([key, value]); return this; }
  limit(n) { this.max = n; return this; }
  range(from, to) { this.offset = from; this.max = to - from + 1; return this; }
  order(name, options) { this.orders.push([String(name), options?.ascending !== false]); return this; }
  select(columns, options) {
    if (typeof columns === 'string') this.columns = columns;
    if (options?.count === 'exact') this.countExact = true;
    return this;
  }
  whereClause(params) {
    if (!this.filters.length) return '';
    const parts = this.filters.map(([key, value]) => {
      if (value === null || value === undefined) return `${qident(key)} IS NULL`;
      params.push(bindValue(value));
      return `${qident(key)} = $${params.length}`;
    });
    return ` WHERE ${parts.join(' AND ')}`;
  }
  async run() {
    const params = [];
    let sql;
    if (this.op === 'read') {
      sql = `SELECT ${colList(this.columns)} FROM app.${qident(this.table)}${this.whereClause(params)}`;
      if (this.orders.length) {
        sql += ` ORDER BY ${this.orders.map(([n, asc]) => `${qident(n)} ${asc ? 'ASC' : 'DESC'}`).join(', ')}`;
      }
      if (this.max !== null) { params.push(this.max); sql += ` LIMIT $${params.length}`; }
      if (this.offset) { params.push(this.offset); sql += ` OFFSET $${params.length}`; }
      const res = await pool.query(sql, params);
      const out = { data: res.rows, error: null };
      if (this.countExact) {
        const cp = [];
        const csql = `SELECT count(*)::bigint AS c FROM app.${qident(this.table)}${this.whereClause(cp)}`;
        const cres = await pool.query(csql, cp);
        out.count = Number(cres.rows[0].c);
      }
      return out;
    }
    if (this.op === 'insert') {
      const incoming = Array.isArray(this.values) ? this.values : [this.values];
      if (!incoming.length) return { data: [], error: null };
      const keys = [...new Set(incoming.flatMap((r) => Object.keys(r)))];
      const tuples = incoming.map((row) => `(${keys.map((k) => {
        params.push(bindValue(row[k] === undefined ? null : row[k]));
        return `$${params.length}`;
      }).join(', ')})`);
      sql = `INSERT INTO app.${qident(this.table)} (${keys.map(qident).join(', ')}) VALUES ${tuples.join(', ')}`;
      if (this.onConflict) {
        const conflict = this.onConflict.split(',').map((c) => qident(c.trim())).join(', ');
        sql += ` ON CONFLICT (${conflict}) DO NOTHING`;
      }
      sql += ` RETURNING ${colList(this.columns)}`;
      const res = await pool.query(sql, params);
      return { data: res.rows, error: null };
    }
    if (this.op === 'update') {
      const keys = Object.keys(this.values);
      const sets = keys.map((k) => {
        params.push(bindValue(this.values[k]));
        return `${qident(k)} = $${params.length}`;
      });
      sql = `UPDATE app.${qident(this.table)} SET ${sets.join(', ')}${this.whereClause(params)} RETURNING ${colList(this.columns)}`;
      const res = await pool.query(sql, params);
      return { data: res.rows, error: null };
    }
    sql = `DELETE FROM app.${qident(this.table)}${this.whereClause(params)} RETURNING ${colList(this.columns)}`;
    const res = await pool.query(sql, params);
    return { data: res.rows, error: null };
  }
  then(resolvePromise, rejectPromise) {
    this.execution ??= this.run().catch((error) => ({
      data: null,
      error: { code: error.code || 'write_failed', status: error.code === '23505' ? 409 : 500 },
    }));
    return this.execution.then(resolvePromise, rejectPromise);
  }
}

const db = {
  from(table) {
    return {
      select: (columns, options) => new Query(table, 'read').select(columns, options),
      insertIfAbsent: (row, options) => new Query(table, 'insert', row, options?.onConflict),
      update: (row) => new Query(table, 'update', row),
      delete: () => new Query(table, 'delete'),
    };
  },
};

// ---- storage：本地磁盘 + HMAC 签名 URL ----
const MIME = {
  '.pdf': 'application/pdf', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.zip': 'application/zip',
};
function storagePath(key) {
  const full = resolve(join(STORAGE_DIR, key));
  if (!full.startsWith(STORAGE_DIR + sep)) throw new Error('bad storage key');
  return full;
}
function signToken(op, key, ttlSeconds) {
  const payload = Buffer.from(JSON.stringify({ op, key, exp: Date.now() + ttlSeconds * 1000 })).toString('base64url');
  const sig = createHmac('sha256', STORAGE_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function verifyToken(token, op) {
  const [payload, sig] = String(token).split('.');
  if (!payload || !sig) return null;
  const expected = createHmac('sha256', STORAGE_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig); const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.op !== op || data.exp < Date.now() || typeof data.key !== 'string') return null;
    return data.key;
  } catch { return null; }
}
const storage = {
  async createSignedUploadUrl(key) {
    return { signedUrl: `${ORIGIN}${PREFIX}/api/__storage__/${signToken('put', key, 600)}` };
  },
  async createSignedUrl(key, ttlSeconds = 300) {
    return { signedUrl: `${ORIGIN}${PREFIX}/api/__storage__/${signToken('get', key, ttlSeconds)}` };
  },
  async download(key) {
    try {
      const bytes = readFileSync(storagePath(key));
      return new Response(bytes, {
        status: 200,
        headers: { 'content-type': MIME[extname(key).toLowerCase()] || 'application/octet-stream' },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  },
  async remove(keys) {
    for (const key of keys) {
      try { unlinkSync(storagePath(key)); } catch { /* 已不存在 */ }
    }
    return { ok: true };
  },
};

const ALLOWED_ORIGINS = [...new Set([ORIGIN, ...(process.env.ALLOWED_ORIGINS || 'https://minibaob.github.io').split(',').map((v) => v.trim()).filter(Boolean)])];
const handle = createApplication({ db, origin: () => ALLOWED_ORIGINS, storage });
function corsHeaders(req) {
  const origin = req.headers.origin;
  if (!origin || !ALLOWED_ORIGINS.includes(origin)) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-credentials': 'true',
    vary: 'Origin',
  };
}

async function readBody(req, limit = 12 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('payload_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, ORIGIN);
    // 签名存储直传/直下（令牌自带 op/key/过期，HMAC 校验）
    const storageMatch = url.pathname.match(/^\/(?:eduai|eduai-api)\/api\/__storage__\/([^/]+)$/);
    if (storageMatch) {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...corsHeaders(req), 'access-control-allow-methods': 'PUT, GET, OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '600' }).end();
        return;
      }
      if (req.method === 'PUT') {
        const key = verifyToken(storageMatch[1], 'put');
        if (!key) { res.writeHead(403).end(); return; }
        const body = await readBody(req, 11 * 1024 * 1024);
        const full = storagePath(key);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, body);
        res.writeHead(200, { 'content-type': 'application/json', ...corsHeaders(req) }).end('{"ok":true}');
        return;
      }
      if (req.method === 'GET') {
        const key = verifyToken(storageMatch[1], 'get');
        if (!key) { res.writeHead(403).end(); return; }
        const object = await storage.download(key);
        if (!object.ok) { res.writeHead(404).end(); return; }
        const bytes = Buffer.from(await object.arrayBuffer());
        res.writeHead(200, {
          'content-type': object.headers.get('content-type'),
          'content-length': bytes.length,
          'cache-control': 'private, no-store', ...corsHeaders(req),
        }).end(bytes);
        return;
      }
      res.writeHead(405).end();
      return;
    }
    // 业务 API：/eduai/api/... → router 期望的 /functions/v1/app/api/...
    const prefixMatch = url.pathname.match(/^\/(?:eduai|eduai-api)(\/api\/.*)$/);
    if (!prefixMatch) { res.writeHead(404).end(); return; }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...corsHeaders(req), 'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '600' }).end();
      return;
    }
    const appPath = `/functions/v1/app${prefixMatch[1]}${url.search}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    }
    let body;
    if (!['GET', 'HEAD'].includes(req.method)) body = await readBody(req);
    const request = new Request(`${ORIGIN}${appPath}`, {
      method: req.method, headers, ...(body && body.length ? { body } : {}),
    });
    const response = await handle({ request, requestId: 'self-host' });
    const outHeaders = {};
    response.headers.forEach((v, k) => { outHeaders[k] = v; });
    Object.assign(outHeaders, corsHeaders(req));
    const setCookies = (response.headers.getSetCookie?.() ?? [])
      .map((c) => c.replace(/SameSite=Lax/i, 'SameSite=None'));
    if (setCookies.length) outHeaders['set-cookie'] = setCookies;
    const bytes = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, outHeaders).end(bytes);
  } catch (error) {
    console.error(JSON.stringify({ event: 'eduai_api_error', message: String(error?.message || error) }));
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
    res.end('{"error":"service_unavailable"}');
  }
});
export { db, storage, handle, pool };
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, '127.0.0.1', () => {
    console.log(JSON.stringify({ event: 'eduai_api_listen', port: PORT, origin: ORIGIN, prefix: PREFIX }));
  });
}
