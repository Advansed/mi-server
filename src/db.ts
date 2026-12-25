import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PrismaMssql } from "@prisma/adapter-mssql";
import { Prisma, PrismaClient } from "@prisma/client";

const ENV_KEYS = new Set([
  "DATABASE_URL",
  "EXCHANGE_KEY",
  "PORT",
  "DB_USER",
  "DB_PASSWORD",
  "VTB_URL",
  "VTB_USER",
  "VTB_PASS",
  "VTB_RETURN_URL",
  "VTB_FAIL_URL",
  "EVOTOR_URL",
  "EVOTOR_TOKEN",
  "EVOTOR_REFRESH_TOKEN",
  "EVOTOR_USER_ID",
  "EVOTOR_ANDROID_ID",
]);

function loadEnv(file: string) {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
    if (code === "ENOENT") return;
    throw err;
  }

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!ENV_KEYS.has(key)) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === '"' || first === "'") && first === last) value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

function decodePart(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function sqlConfig(url: string | undefined) {
  const fail = (message: string): never => {
    console.error(message);
    throw new Error(message);
  };
  if (!url || !url.startsWith("sqlserver://")) {
    return fail("DATABASE_URL должен начинаться с sqlserver://");
  }

  const rest = url.slice("sqlserver://".length);
  const splitAt = rest.indexOf(";");
  const hostPart = splitAt === -1 ? rest : rest.slice(0, splitAt);
  const paramPart = splitAt === -1 ? "" : rest.slice(splitAt + 1);
  const params = new Map<string, string>();
  for (const piece of paramPart.split(";")) {
    if (!piece) continue;
    const eq = piece.indexOf("=");
    if (eq <= 0) continue;
    params.set(piece.slice(0, eq).trim().toLowerCase(), piece.slice(eq + 1).trim());
  }

  const colon = hostPart.lastIndexOf(":");
  const server = (colon === -1 ? hostPart : hostPart.slice(0, colon)).trim();
  const port = colon === -1 ? 1433 : Number(hostPart.slice(colon + 1));
  const database = params.get("database") || params.get("initial catalog") || "";
  const userFromEnv = process.env.DB_USER ?? "";
  const passwordFromEnv = process.env.DB_PASSWORD ?? "";
  const user = userFromEnv || decodePart(params.get("user") || params.get("username") || params.get("uid") || "");
  const password = passwordFromEnv || decodePart(params.get("password") || params.get("pwd") || "");
  const passwordSource = passwordFromEnv ? "DB_PASSWORD" : "DATABASE_URL";
  const encryptRaw = (params.get("encrypt") || "").toLowerCase();
  const trustRaw = (params.get("trustservercertificate") || "").toLowerCase();
  const encrypt = encryptRaw === "true" || encryptRaw === "yes" || encryptRaw === "1";
  const trustServerCertificate = trustRaw !== "false" && trustRaw !== "no" && trustRaw !== "0";

  if (!server || !database) return fail("В DATABASE_URL нет хоста или базы SQL Server.");
  if (!Number.isInteger(port) || port <= 0) return fail("В DATABASE_URL указан неверный порт SQL Server.");
  if (!user || !password) {
    return fail("Нет пользователя или пароля SQL Server. Задайте DB_USER и DB_PASSWORD либо user и password в DATABASE_URL.");
  }

  return { server, port, database, user, password, passwordSource, encrypt, trustServerCertificate };
}

function errorText(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

export function describeDbError(err: unknown) {
  const detail = driverDetail(err);
  if (detail.includes("Authentication failed") || detail.includes("Login failed") || detail.includes("18456")) {
    return `SQL Server не принял логин. ${detail}`;
  }
  return detail;
}

function driverDetail(err: unknown) {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = current as {
      number?: unknown;
      code?: unknown;
      message?: unknown;
      originalMessage?: unknown;
      originalError?: unknown;
      cause?: unknown;
      driverAdapterError?: unknown;
      meta?: { driverAdapterError?: unknown };
    };
    const bits: string[] = [];
    if (record.number != null) bits.push(`number=${String(record.number)}`);
    if (record.code != null && String(record.code) !== String(record.number)) bits.push(`code=${String(record.code)}`);
    const text = typeof record.originalMessage === "string" && record.originalMessage ? record.originalMessage : record.message;
    if (typeof text === "string" && text && !text.includes("Invalid `")) bits.push(text);
    if (bits.length) parts.push(bits.join(" "));
    current = record.originalError ?? record.cause ?? record.driverAdapterError ?? record.meta?.driverAdapterError;
  }
  return parts.join(" | ") || errorText(err);
}

loadEnv(join(__dirname, "..", ".env"));

const sql = sqlConfig(process.env.DATABASE_URL);
const poolLabel = `${sql.server}:${sql.port} ${sql.database} user ${sql.user}`;

const POOL_BREAK = ["ECONNCLOSED", "ENOTOPEN", "ESOCKET", "ETIMEOUT"];

function mssqlConfig() {
  return {
    server: sql.server,
    port: sql.port,
    database: sql.database,
    user: sql.user,
    password: sql.password,
    connectionTimeout: 15_000,
    requestTimeout: 20_000,
    pool: {
      max: 10,
      min: 0,
      idleTimeoutMillis: 20_000,
      acquireTimeoutMillis: 15_000,
      createTimeoutMillis: 15_000,
      destroyTimeoutMillis: 5_000,
    },
    options: {
      encrypt: sql.encrypt,
      trustServerCertificate: sql.trustServerCertificate,
      enableArithAbort: true,
      connectTimeout: 15_000,
      requestTimeout: 20_000,
      appName: "mi-server",
      keepAlive: true,
      keepAliveInitialDelay: 30_000,
    },
  };
}

function isPoolBreak(detail: string) {
  return POOL_BREAK.some((code) => detail.includes(code));
}

let nextId = 0;
let activeId = 0;
let current: PrismaClient;
let replacing = false;

function createClient() {
  const id = ++nextId;
  const adapter = new PrismaMssql(mssqlConfig(), {
    onPoolError(err) {
      const detail = driverDetail(err);
      console.error(`[pool] error ${poolLabel}: ${detail}`);
      if (id !== activeId || !isPoolBreak(detail)) return;
      void replaceClient(detail);
    },
    onConnectionError(err) {
      const detail = driverDetail(err);
      console.error(`[pool] connection ${poolLabel}: ${detail}`);
      if (id !== activeId || !isPoolBreak(detail)) return;
      void replaceClient(detail);
    },
  });
  return { id, client: new PrismaClient({ adapter }) };
}

async function replaceClient(reason: string) {
  if (replacing) return;
  replacing = true;
  const previous = current;
  const next = createClient();
  console.error(`[pool] replace ${poolLabel}: ${reason}`);
  try {
    await next.client.$connect();
    current = next.client;
    activeId = next.id;
    console.log(`[pool] replaced ${poolLabel}`);
    void previous.$disconnect().catch((err: unknown) => {
      console.error(`[pool] disconnect ${poolLabel}: ${driverDetail(err)}`);
    });
  } catch (err) {
    console.error(`[pool] replace failed ${poolLabel}: ${driverDetail(err)}`);
    void next.client.$disconnect().catch(() => undefined);
  } finally {
    replacing = false;
  }
}

const first = createClient();
current = first.client;
activeId = first.id;

export const prisma = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    const client = current;
    const value = client[prop as keyof PrismaClient];
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(client) : value;
  },
});

setInterval(() => {
  void current.$queryRaw`SELECT 1`.catch((err: unknown) => {
    void replaceClient(driverDetail(err));
  });
}, 60_000);

console.log(
  `[pool] connecting ${poolLabel} passwordSource=${sql.passwordSource} passwordLength=${sql.password.length} passwordHasAt=${sql.password.includes("@")}`,
);
void current.$connect().then(
  () => console.log(`[pool] connected ${poolLabel}`),
  (err: unknown) => console.error(`[pool] connect failed ${poolLabel}: ${driverDetail(err)}`),
);
export type Tx = Prisma.TransactionClient;
