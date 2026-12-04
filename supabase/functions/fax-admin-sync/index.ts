// Supabase Edge Function: fax-admin-sync
// Deploy with verify_jwt=false: this handler performs its own server-side admin
// authentication. Never place service-role credentials in the iOS application.
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-csrf-token, x-package-id, x-filename",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};
const BUCKET = "fax-patches";
const MAX_UPLOAD = 50 * 1024 * 1024;
const SESSION_MS = 8 * 60 * 60 * 1000;
const SIGNED_URL_SECONDS = 15 * 60;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const encoder = new TextEncoder();
type Json = Record<string, unknown>;
class HttpError extends Error {
  constructor(readonly status: number, readonly publicMessage: string) { super(publicMessage); }
}
function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: CORS });
}
function fail(status: number, message: string): never { throw new HttpError(status, message); }
function b64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}
function fromB64url(value: string): Uint8Array {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const raw = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}
function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return b64url(bytes);
}
async function hashB64(value: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}
function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let mismatch = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) mismatch |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return mismatch === 0;
}
async function getDb(): Promise<SupabaseClient> {
  const url = Deno.env.get("SUPABASE_URL");
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (!url || !raw) fail(500, "Service unavailable");
  let secrets: unknown;
  try { secrets = JSON.parse(raw); } catch { fail(500, "Service unavailable"); }
  let key: unknown;
  if (Array.isArray(secrets)) {
    const item = secrets.find((entry) => entry && typeof entry === "object" && (entry as Json).name === "default");
    key = item && (item as Json).secret;
  } else if (secrets && typeof secrets === "object") {
    const item = (secrets as Json).default;
    key = typeof item === "string" ? item : item && typeof item === "object" ? (item as Json).secret : undefined;
  }
  if (typeof key !== "string" || !key) fail(500, "Service unavailable");
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}
async function checked<T>(query: PromiseLike<{ data: T; error: unknown }>): Promise<T> {
  const { data, error } = await query;
  if (error) throw new Error("database operation failed");
  return data;
}
async function jsonBody(req: Request): Promise<Json> {
  if (!(req.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) fail(415, "Expected JSON");
  let value: unknown;
  try { value = await req.json(); } catch { fail(400, "Invalid request"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(400, "Invalid request");
  return value as Json;
}
async function verifyPassword(password: string, saltText: unknown, digestText: unknown): Promise<boolean> {
  if (typeof saltText !== "string" || typeof digestText !== "string") return false;
  let salt: Uint8Array;
  let expected: Uint8Array;
  try { salt = fromB64url(saltText); expected = fromB64url(digestText); } catch { return false; }
  if (salt.length !== 16 || expected.length !== 64) return false;
  const material = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const derived = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-512", salt, iterations: 600000 }, material, 512,
  ));
  return constantTimeEqual(derived, expected);
}
async function identityHash(req: Request): Promise<string> {
  // Supabase's gateway supplies these headers. A global throttle in the database
  // remains active even if a caller attempts to vary the forwarded address.
  const identity = req.headers.get("cf-connecting-ip") ?? req.headers.get("x-real-ip") ?? req.headers.get("x-forwarded-for") ?? "unknown";
  return await hashB64(identity.slice(0, 320));
}
async function rateLimit(db: SupabaseClient, hash: string): Promise<void> {
  const result = await checked<Json>(db.rpc("fax_panel_store", {
    p_operation: "login_attempt",
    p_data: { identity_hash: hash },
  }));
  if (result?.ok !== true || (result.data as Json | undefined)?.blocked === true) fail(429, "Too many attempts");
}
async function clearRateLimit(db: SupabaseClient, hash: string): Promise<void> {
  await checked(db.rpc("fax_panel_store", { p_operation: "clear_attempts", p_data: { identity_hash: hash } }));
}
async function login(req: Request, db: SupabaseClient): Promise<Response> {
  const body = await jsonBody(req);
  const password = body.password;
  if (typeof password !== "string" || password.length < 1 || password.length > 512) fail(400, "Invalid credentials");
  const identity = await identityHash(req);
  await rateLimit(db, identity);
  const credential = await checked<Json | null>(db.from("fax_panel_admin_credentials")
    .select("password_salt,password_digest,credential_version").eq("id", 1).maybeSingle());
  const valid = credential ? await verifyPassword(password, credential.password_salt, credential.password_digest) : false;
  if (!valid || !credential) fail(401, "Invalid credentials");

  const token = randomToken();
  const csrf = randomToken();
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_MS);
  await checked(db.from("fax_panel_admin_sessions").insert({
    token_hash: await hashB64(token),
    csrf_hash: await hashB64(csrf),
    credential_version: credential.credential_version,
    expires_at: expires.toISOString(),
    created_at: now.toISOString(),
    revoked_at: null,
  }));
  await clearRateLimit(db, identity);
  return reply({ token, csrf_token: csrf, expires_at: expires.toISOString() });
}
async function requireAdmin(req: Request, db: SupabaseClient): Promise<void> {
  const authorization = req.headers.get("authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(authorization);
  const csrf = req.headers.get("x-csrf-token") ?? "";
  if (!match || csrf.length !== 43) fail(401, "Unauthorized");
  const tokenHash = await hashB64(match[1]);
  const csrfHash = await hashB64(csrf);
  const session = await checked<Json | null>(db.from("fax_panel_admin_sessions")
    .select("token_hash,csrf_hash,credential_version,expires_at,revoked_at")
    .eq("token_hash", tokenHash).maybeSingle());
  const credential = await checked<Json | null>(db.from("fax_panel_admin_credentials")
    .select("credential_version").eq("id", 1).maybeSingle());
  if (!session || !credential || session.revoked_at || session.csrf_hash !== csrfHash
      || session.credential_version !== credential.credential_version
      || Date.parse(String(session.expires_at)) <= Date.now()) fail(401, "Unauthorized");
}
async function state(db: SupabaseClient): Promise<Response> {
  const row = await checked<Json | null>(db.from("fax_shared_patch_state")
    .select("locked_patch_ids,replacements,version,updated_at").eq("id", 1).maybeSingle());
  const locked = row?.locked_patch_ids ?? [];
  const replacements = row?.replacements ?? {};
  if (!Array.isArray(locked) || locked.length > 500 || !locked.every((id) => typeof id === "string" && UUID_RE.test(id))
      || !replacements || typeof replacements !== "object" || Array.isArray(replacements)) fail(500, "State unavailable");
  const replacementsMap = replacements as Record<string, unknown>;
  const rows = await checked<Array<Json>>(db.from("fax_shared_patch_packages")
    .select("package_id,storage_path,filename,sha256,size_bytes,uploaded_at,is_active")
    .order("uploaded_at", { ascending: false }).limit(500));
  const packages: Record<string, unknown> = {};
  const removedPackageIDs: string[] = [];
  for (const item of rows ?? []) {
    const id = String(item.package_id).toLowerCase();
    if (!UUID_RE.test(id)) fail(500, "State unavailable");
    if (item.is_active !== true) {
      removedPackageIDs.push(id);
      continue;
    }
    const signed = await db.storage.from(BUCKET).createSignedUrl(String(item.storage_path), SIGNED_URL_SECONDS);
    if (signed.error || !signed.data?.signedUrl) fail(503, "State unavailable");
    packages[id] = {
      filename: item.filename, sha256: item.sha256, size_bytes: item.size_bytes,
      uploaded_at: item.uploaded_at, url: signed.data.signedUrl,
    };
  }
  return reply({ locked_patch_ids: locked, replacements, version: row?.version ?? 0, updated_at: row?.updated_at ?? null, packages, removed_package_ids: removedPackageIDs });
}
function normalizedReplacements(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(400, "Invalid replacements");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 500) fail(400, "Too many replacements");
  const result: Record<string, string> = {};
  for (const [from, to] of entries) {
    if (!UUID_RE.test(from) || typeof to !== "string" || !UUID_RE.test(to) || from.toLowerCase() === to.toLowerCase()) fail(400, "Invalid replacements");
    result[from.toLowerCase()] = to.toLowerCase();
  }
  return result;
}
async function update(req: Request, db: SupabaseClient): Promise<Response> {
  await requireAdmin(req, db);
  const body = await jsonBody(req);
  const version = body.version;
  const lockValue = body.locked_patch_ids;
  if (!Number.isSafeInteger(version) || Number(version) < 0 || !Array.isArray(lockValue) || lockValue.length > 500
      || !lockValue.every((id) => typeof id === "string" && UUID_RE.test(id))) fail(400, "Invalid state");
  const locked = [...new Set((lockValue as string[]).map((id) => id.toLowerCase()))];
  const replacements = normalizedReplacements(body.replacements);
  const targets = [...new Set(Object.values(replacements))];
  if (targets.length) {
    const rows = await checked<Array<Json>>(db.from("fax_shared_patch_packages").select("package_id").in("package_id", targets));
    const registered = new Set((rows ?? []).map((item) => String(item.package_id).toLowerCase()));
    if (targets.some((id) => !registered.has(id))) fail(400, "Unknown destination package");
  }
  const current = await checked<Json | null>(db.from("fax_shared_patch_state").select("version").eq("id", 1).maybeSingle());
  if (!current || current.version !== version) fail(409, "Version conflict");
  const saved = await checked<Json | null>(db.from("fax_shared_patch_state")
    .update({ locked_patch_ids: locked, replacements, version: Number(version) + 1, updated_at: new Date().toISOString() })
    .eq("id", 1).eq("version", version).select("version,updated_at").maybeSingle());
  if (!saved) fail(409, "Version conflict");
  return reply({ version: saved.version, updated_at: saved.updated_at });
}
function safeFilename(raw: string | null): string {
  if (!raw || raw.length > 255) fail(400, "Invalid filename");
  const basename = raw.replaceAll("\\", "/").split("/").pop() ?? "";
  const clean = basename.normalize("NFKC").replace(/[^A-Za-z0-9._() -]/gu, "_").replace(/^[. ]+|[. ]+$/gu, "");
  if (!clean || clean === "." || clean === "..") fail(400, "Invalid filename");
  return clean.slice(0, 180);
}
async function upload(req: Request, db: SupabaseClient): Promise<Response> {
  await requireAdmin(req, db);
  const packageId = req.headers.get("x-package-id") ?? "";
  if (!UUID_RE.test(packageId)) fail(400, "Invalid package id");
  const filename = safeFilename(req.headers.get("x-filename"));
  const length = req.headers.get("content-length");
  if (length && (!/^\d+$/u.test(length) || Number(length) > MAX_UPLOAD)) fail(413, "Upload too large");
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_UPLOAD) fail(413, "Upload too large");
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const storagePath = `${packageId.toLowerCase()}.3105`;
  const { error } = await db.storage.from(BUCKET).upload(storagePath, bytes, { upsert: true, contentType: "application/octet-stream" });
  if (error) fail(503, "Upload failed");
  await checked(db.from("fax_shared_patch_packages").upsert({
    package_id: packageId.toLowerCase(), storage_path: storagePath, filename,
    sha256: digest, size_bytes: bytes.byteLength, uploaded_at: new Date().toISOString(), is_active: true,
  }, { onConflict: "package_id" }));
  return reply({ package_id: packageId.toLowerCase(), filename, sha256: digest, size_bytes: bytes.byteLength });
}
async function removeSharedPackage(req: Request, db: SupabaseClient): Promise<Response> {
  await requireAdmin(req, db);
  const body = await jsonBody(req);
  const packageID = body.package_id;
  if (typeof packageID !== "string" || !UUID_RE.test(packageID)) fail(400, "Invalid package id");
  const result = await checked<unknown>(db.rpc("fax_admin_remove_shared_patch", { p_package_id: packageID.toLowerCase() }));
  if (result !== true) fail(404, "Package not found");
  const storagePath = `${packageID.toLowerCase()}.3105`;
  await db.storage.from(BUCKET).remove([storagePath]);
  return reply({ package_id: packageID.toLowerCase(), removed: true });
}
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "GET" && req.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  try {
    const url = new URL(req.url);
    const action = url.searchParams.get("action") ?? (req.method === "GET" ? "state" : "");
    const db = await getDb();
    if (action === "state" && req.method === "GET") return await state(db);
    if (action === "login" && req.method === "POST") return await login(req, db);
    if (action === "update" && req.method === "POST") return await update(req, db);
    if (action === "upload" && req.method === "POST") return await upload(req, db);
    if (action === "remove" && req.method === "POST") return await removeSharedPackage(req, db);
    return reply({ error: "Invalid action" }, 400);
  } catch (error) {
    if (error instanceof HttpError) return reply({ error: error.publicMessage }, error.status);
    // Never log request bodies, passwords, session tokens or provider errors.
    return reply({ error: "Internal server error" }, 500);
  }
});
