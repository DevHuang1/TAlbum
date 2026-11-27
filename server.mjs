import { createHash, createHmac, scryptSync, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, extname } from "node:path";
import pg from "pg";

const { Pool } = pg;
const port = Number(process.env.PORT || 8765);
const albumDomain = process.env.ALBUM_DOMAIN?.toLowerCase();
const uploadDomain = process.env.UPLOAD_DOMAIN?.toLowerCase();
const hosted = Boolean(albumDomain || uploadDomain);
const uploadUser = process.env.UPLOAD_USER || "owner";
const uploadPassword = process.env.UPLOAD_PASSWORD || "";
const sessionKey = uploadPassword ? scryptSync(uploadPassword, "fieldnotes-session-v1", 32) : null;
const sessionCookieName = "fieldnotes_session";
const sessionTtlSeconds = 30 * 24 * 60 * 60;
const hostnamePattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9][a-z0-9-]{0,62}$/;
if (hosted && (!hostnamePattern.test(albumDomain ?? "") ||
    !hostnamePattern.test(uploadDomain ?? "") || albumDomain === uploadDomain)) {
  throw new Error("Set ALBUM_DOMAIN and UPLOAD_DOMAIN to two different hostnames.");
}
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be between 1 and 65535.");
}

const MiB = 1024 * 1024;
const maxFileSize = 20 * MiB;
const maxTotalSize = 50 * MiB;
const maxRequestSize = maxTotalSize + MiB;
const maxFiles = 10;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 });
pool.on("error", error => console.error("PostgreSQL connection error:", error.code ?? error.message));

async function inTransaction(operation) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

await inTransaction(async client => {
  await client.query("SELECT pg_advisory_xact_lock(1336991487)");
  await client.query(`
    CREATE TABLE IF NOT EXISTS collections (
      name text PRIMARY KEY CHECK (char_length(name) BETWEEN 1 AND 60),
      name_key text NOT NULL UNIQUE
    );
    INSERT INTO collections (name, name_key)
      VALUES ('Everyday', 'everyday'), ('Outdoors', 'outdoors'), ('City', 'city')
      ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS photos (
      id uuid PRIMARY KEY,
      title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 255),
      category text NOT NULL,
      added_at timestamptz NOT NULL,
      mime_type text NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif')),
      image_data bytea NOT NULL
    );
    CREATE INDEX IF NOT EXISTS photos_added_at_idx ON photos (added_at DESC, id);
    DO $$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'photos'::regclass
                    AND conname = 'photos_collection_fkey') THEN
        ALTER TABLE photos DROP CONSTRAINT IF EXISTS photos_category_check;
        ALTER TABLE photos ADD CONSTRAINT photos_collection_fkey FOREIGN KEY (category) REFERENCES collections (name);
      END IF;
    END $$;
  `);
});

const staticTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};
const localHosts = new Set(["localhost:" + port, "127.0.0.1:" + port]);
const assetPath = /^\/assets\/[a-z0-9-]+\.(jpg|woff2|txt)$/i;
const photoPath = /^\/api\/photos\/([0-9a-f-]+)$/i;
const photoFields = "id, title, category, added_at";
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(response, status, contentType, body, head = false) {
  response.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
  });
  response.end(head ? undefined : body);
}

function json(response, status, data, head = false) {
  send(response, status, "application/json; charset=utf-8", JSON.stringify(data), head);
}

function hashEqual(left, right) {
  const leftDigest = createHash("sha256").update(left).digest();
  const rightDigest = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function readCookie(request, name) {
  const header = request.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function createSessionToken() {
  const expiresAt = Date.now() + sessionTtlSeconds * 1000;
  const sig = createHmac("sha256", sessionKey).update(String(expiresAt)).digest("base64url");
  return `${expiresAt}.${sig}`;
}

function isAuthenticated(request) {
  if (!sessionKey) return false;
  const token = readCookie(request, sessionCookieName);
  if (!token) return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const expiresAt = Number(token.slice(0, dot));
  const sig = token.slice(dot + 1);
  if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) return false;
  const expected = createHmac("sha256", sessionKey).update(String(expiresAt)).digest("base64url");
  return hashEqual(sig, expected);
}

function setSessionCookie(response, value, maxAge) {
  const attrs = [
    `${sessionCookieName}=${value}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${maxAge}`,
  ];
  if (hosted) attrs.push("Secure");
  response.setHeader("Set-Cookie", attrs.join("; "));
}

async function readJson(request, limit = 4096) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
    throw new HttpError(415, "Send JSON data.");
  }
  const body = await readBody(request, limit, "The request body is too large.");
  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(400, "The request body could not be read.");
  }
}

function identifyImage(bytes) {
  if (bytes.length < 12) return undefined;
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.subarray(0, 8).equals(pngSignature)) return "image/png";
  const gifHeader = bytes.toString("ascii", 0, 6);
  if (gifHeader === "GIF87a" || gifHeader === "GIF89a") return "image/gif";
  const name = bytes.toString("ascii", 8, 12);
  if (bytes.toString("ascii", 0, 4) === "RIFF" && name === "WEBP") return "image/webp";
  const boxEnd = Math.min(bytes.readUInt32BE(0), bytes.length);
  if (bytes.toString("ascii", 4, 8) !== "ftyp" || boxEnd < 16) return undefined;
  if (name === "avif" || name === "avis") return "image/avif";
  for (let i = 16; i + 4 <= Math.min(boxEnd, 512); i += 4) {
    const brand = bytes.toString("ascii", i, i + 4);
    if (brand === "avif" || brand === "avis") return "image/avif";
  }
  return undefined;
}

async function readBody(request, limit, tooLargeMessage) {
  if (Number(request.headers["content-length"]) > limit) {
    request.resume();
    throw new HttpError(413, tooLargeMessage);
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      request.resume();
      throw new HttpError(413, tooLargeMessage);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function collectionName(value) {
  const name = typeof value === "string" ? value.normalize("NFC").trim() : "";
  if (!name || [...name].length > 60 || /\p{Cc}/u.test(name)) {
    throw new HttpError(400, "Enter a collection name of up to 60 characters.");
  }
  return name;
}

async function createCollection(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
    throw new HttpError(415, "Send a collection name.");
  }
  const body = await readBody(request, 4096, "The collection name is too long.");
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new HttpError(400, "The collection name could not be read.");
  }
  const name = collectionName(data?.name);
  const result = await pool.query(`INSERT INTO collections (name, name_key) VALUES ($1, $2)
    ON CONFLICT (name_key) DO UPDATE SET name = collections.name RETURNING name`, [name, name.toLowerCase()]);
  return result.rows[0];
}

async function readUpload(request) {
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data;")) {
    throw new HttpError(415, "Choose photo files to upload.");
  }
  const body = await readBody(request, maxRequestSize, "Upload up to 50 MB at a time.");

  let form;
  let metadata;
  try {
    form = await new Response(body, {
      headers: { "content-type": contentType },
    }).formData();
    metadata = JSON.parse(form.get("metadata"));
  } catch {
    throw new HttpError(400, "The upload could not be read. Choose the photos again.");
  }
  const files = form.getAll("photos");
  if (files.length < 1 || files.length > maxFiles || !Array.isArray(metadata) ||
      metadata.length !== files.length) {
    throw new HttpError(400, "Choose between 1 and 10 photos.");
  }

  let total = 0;
  const records = [];
  for (const [index, file] of files.entries()) {
    const details = metadata[index];
    if (!(file instanceof File) || !details || typeof details.id !== "string" || !uuid.test(details.id) ||
        !Number.isSafeInteger(details.addedAt) ||
        details.addedAt < 0 || details.addedAt > 8.64e15) {
      throw new HttpError(400, "A photo is missing valid details.");
    }
    if ((total += file.size) > maxTotalSize || file.size > maxFileSize) {
      throw new HttpError(413, "Each photo may be up to 20 MB, with up to 50 MB per upload.");
    }
    const bytes = Buffer.from(await file.arrayBuffer());
    const mimeType = identifyImage(bytes);
    if (!mimeType) throw new HttpError(415, "Choose JPEG, PNG, WebP, GIF, or AVIF images.");
    const fallback = basename(file.name, extname(file.name));
    const name = (typeof details.title === "string" ? details.title : fallback).trim();
    const title = [...name.replaceAll("\0", "")].slice(0, 255).join("") || "Untitled photo";
    records.push({ ...details, category: collectionName(details.category), title, bytes, mimeType });
  }
  if (new Set(records.map(record => record.id.toLowerCase())).size !== records.length) {
    throw new HttpError(400, "The upload contains duplicate photo IDs.");
  }
  return records;
}

async function savePhotos(photos) {
  return inTransaction(async client => {
    const names = [...new Set(photos.map(photo => photo.category))];
    const collections = await client.query("SELECT name FROM collections WHERE name = ANY($1::text[])", [names]);
    if (collections.rowCount !== names.length) {
      throw new HttpError(400, "Choose an existing collection for each photo.");
    }
    for (const photo of photos) {
      await client.query(
        `INSERT INTO photos (id, title, category, added_at, mime_type, image_data)
          VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
        [photo.id, photo.title, photo.category, new Date(photo.addedAt), photo.mimeType, photo.bytes],
      );
    }
    const result = await client.query(
      `SELECT ${photoFields} FROM photos WHERE id = ANY($1::uuid[]) ORDER BY added_at DESC, id`,
      [photos.map(photo => photo.id)],
    );
    return result.rows;
  });
}

async function route(request, response) {
  const host = request.headers.host?.toLowerCase();
  if (hosted ? host !== albumDomain && host !== uploadDomain : !localHosts.has(host)) {
    throw new HttpError(421, "This hostname is not configured for Field Notes.");
  }

  const { pathname } = new URL(request.url, "http://field-notes.invalid");
  const method = request.method;
  const head = method === "HEAD";
  const read = head || method === "GET";
  const canUpload = !hosted || host === uploadDomain;
  const requiresAuth = canUpload && hosted && Boolean(sessionKey);
  const authenticated = !requiresAuth || isAuthenticated(request);
  const origin = (hosted ? "https://" : "http://") + host;

  if (!read) {
    if (!canUpload) throw new HttpError(405, "Use the upload subdomain to change the album.");
    if (request.headers.origin !== origin) {
      throw new HttpError(403, "Open the upload page directly to make changes.");
    }
  }

  if (pathname === "/healthz" && read) {
    await pool.query("SELECT 1");
    json(response, 200, { ready: true }, head);
    return;
  }

  if (pathname === "/api/login" && method === "POST") {
    const data = await readJson(request);
    const user = typeof data?.username === "string" ? data.username : "";
    const pass = typeof data?.password === "string" ? data.password : "";
    if (!requiresAuth) {
      json(response, 200, { authenticated: true });
      return;
    }
    if (!user || !pass || !hashEqual(user, uploadUser) || !hashEqual(pass, uploadPassword)) {
      throw new HttpError(401, "Incorrect username or password.");
    }
    setSessionCookie(response, createSessionToken(), sessionTtlSeconds);
    json(response, 200, { authenticated: true });
    return;
  }

  if (pathname === "/api/logout" && method === "POST") {
    setSessionCookie(response, "", 0);
    json(response, 200, { authenticated: false });
    return;
  }

  if (pathname === "/api/config" && read) {
    json(response, 200, {
      canUpload,
      requiresAuth,
      authenticated,
      uploadUrl: canUpload ? null : "https://" + uploadDomain + "/?add=1",
      albumUrl: hosted && canUpload ? "https://" + albumDomain + "/" : null,
    }, head);
    return;
  }

  if (!read && requiresAuth && !authenticated) {
    throw new HttpError(401, "Sign in to make changes.");
  }

  if (pathname === "/api/photos") {
    if (read) {
      const result = await pool.query(`SELECT ${photoFields} FROM photos ORDER BY added_at DESC, id`);
      json(response, 200, result.rows, head);
      return;
    }
    if (method === "POST") {
      json(response, 201, await savePhotos(await readUpload(request)));
      return;
    }
    throw new HttpError(405, "This action is not available.");
  }

  if (pathname === "/api/collections") {
    if (read) {
      const result = await pool.query("SELECT name FROM collections ORDER BY name_key");
      json(response, 200, result.rows.map(row => row.name), head);
      return;
    }
    if (method === "POST") {
      json(response, 200, await createCollection(request));
      return;
    }
    throw new HttpError(405, "This action is not available.");
  }

  const match = pathname.match(photoPath);
  if (match && uuid.test(match[1])) {
    const id = match[1];
    if (read) {
      const result = await pool.query("SELECT mime_type, image_data FROM photos WHERE id = $1", [id]);
      const photo = result.rows[0];
      if (!photo) throw new HttpError(404, "Photo not found.");
      send(response, 200, photo.mime_type, photo.image_data, head);
      return;
    }
    if (method === "DELETE") {
      await pool.query("DELETE FROM photos WHERE id = $1", [id]);
      response.writeHead(204).end();
      return;
    }
    throw new HttpError(405, "This action is not available.");
  }

  if (read && (pathname === "/" || pathname === "/index.html" ||
      pathname === "/album.js" || pathname === "/styles.css" || assetPath.test(pathname))) {
    const file = pathname === "/" ? "index.html" : pathname.slice(1);
    const body = await readFile(new URL(file, import.meta.url));
    send(response, 200, staticTypes[extname(file)], body, head);
    return;
  }

  throw new HttpError(404, "Page not found.");
}

const server = createServer({ requestTimeout: 120_000 }, (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' blob: data:; " +
    "frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'");
  route(request, response).catch(error => {
    if (response.destroyed) return;
    const status = error.status ?? (error.code === "ENOENT" ? 404 : 500);
    if (status === 500) console.error("Field Notes request failed:", error.code ?? error.message);
    const message = error.status ? error.message : status === 404 ? "Page not found." : "The album could not complete that request.";
    json(response, status, { error: message }, request.method === "HEAD");
  });
});

server.listen(port, process.env.BIND_HOST || "127.0.0.1", () => {
  console.log("Field Notes is listening on port " + port);
});

function stop() {
  server.close(async () => { await pool.end(); });
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
