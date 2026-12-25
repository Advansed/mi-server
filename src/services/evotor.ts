import { randomUUID } from "node:crypto";
import { findLogin } from "../auth";
import { prisma } from "../db";
import { isGuid } from "../guid";
import { asNumber, parseJson } from "../json";

const BASE_DEFAULT = "https://mobcashier.evotor.ru";

let accessToken = "";
let refreshToken = "";

function evotorConfig() {
  const baseUrl = (process.env.EVOTOR_URL || BASE_DEFAULT).replace(/\/$/, "");
  const userId = process.env.EVOTOR_USER_ID?.trim() ?? "";
  const androidId = process.env.EVOTOR_ANDROID_ID?.trim() ?? "";
  if (!accessToken) accessToken = process.env.EVOTOR_TOKEN?.trim() ?? "";
  if (!refreshToken) refreshToken = process.env.EVOTOR_REFRESH_TOKEN?.trim() ?? "";
  if (!baseUrl || !userId || !androidId || !accessToken) {
    throw new Error("Не заданы параметры Эвотор");
  }
  return { baseUrl, userId, androidId };
}

function evotorMessage(data: unknown, fallback: string) {
  if (!data || typeof data !== "object") return fallback;
  const row = data as Record<string, unknown>;
  const message = typeof row.error_message === "string" ? row.error_message.trim() : "";
  const text = typeof row.message === "string" ? row.message.trim() : "";
  return message || text || fallback;
}

async function readJson(response: Response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { message: text.slice(0, 300) };
  }
}

async function refreshAccess() {
  const { baseUrl, androidId } = evotorConfig();
  if (!refreshToken) throw new Error("Эвотор отклонил токен");
  const response = await fetch(`${baseUrl}/api/v1/authorize/refresh`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      AndroidId: androidId,
      Authorization: `Bearer ${refreshToken}`,
    },
    body: JSON.stringify({ refresh_token: refreshToken }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await readJson(response);
  const payload = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const nested = payload.data && typeof payload.data === "object" ? (payload.data as Record<string, unknown>) : payload;
  const next = typeof nested.token === "string" ? nested.token.trim() : "";
  if (!response.ok || !next) throw new Error(evotorMessage(data, "Не удалось обновить токен Эвотор"));
  accessToken = next;
  if (typeof nested.refresh_token === "string" && nested.refresh_token.trim()) {
    refreshToken = nested.refresh_token.trim();
  }
}

async function evotorFetch(path: string, init: RequestInit, retried = false): Promise<unknown> {
  const { baseUrl, androidId } = evotorConfig();
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      AndroidId: androidId,
      Authorization: `Bearer ${accessToken}`,
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 401 && !retried) {
    await refreshAccess();
    return evotorFetch(path, init, true);
  }
  const data = await readJson(response);
  if (!response.ok) throw new Error(evotorMessage(data, `Эвотор ответил HTTP ${response.status}`));
  return data;
}

function asRows(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter((row): row is Record<string, unknown> => !!row && typeof row === "object");
  if (value && typeof value === "object") {
    const row = value as Record<string, unknown>;
    if (Array.isArray(row.content)) return asRows(row.content);
    if (Array.isArray(row.data)) return asRows(row.data);
    if (row.data && typeof row.data === "object") return asRows(row.data);
  }
  return [];
}

function pageCount(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const direct = asNumber(row.totalPages);
  if (direct != null) return direct;
  if (row.data && typeof row.data === "object") return asNumber((row.data as Record<string, unknown>).totalPages);
  return null;
}

function textOf(value: unknown) {
  return typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
}

function lineNumber(value: unknown) {
  if (typeof value === "string") {
    const n = Number(value.replace(/\s/g, "").replace(",", "."));
    return Number.isFinite(n) ? n : null;
  }
  return asNumber(value);
}

function positionsOf(works: unknown) {
  const parsed = typeof works === "string" ? parseJson(works) : works;
  const rows = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { works?: unknown }).works)
      ? (parsed as { works: unknown[] }).works
      : [];
  const positions = [];
  for (const item of rows) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const price = lineNumber(row.tarif ?? row.price ?? row.cost);
    if (price == null || price <= 0) continue;
    const quantity = lineNumber(row.amount ?? row.qty ?? row.quantity ?? row.count) ?? 1;
    if (quantity <= 0) continue;
    const name = textOf(row.work ?? row.name ?? row.works_name ?? row.equipment) || "Услуга";
    positions.push({
      name,
      price,
      quantity,
      measureName: "шт",
      settlement_method_type: "FULL",
      type: "NORMAL",
    });
  }
  return positions;
}

async function pendingReceipt(receiptUuid: string) {
  let page = 0;
  for (;;) {
    const data = await evotorFetch(`/api/v1/orders/get?page_size=50&page_number=${page}`, { method: "GET" });
    const rows = asRows(data);
    if (rows.some((row) => textOf(row.receipt_uuid).toLowerCase() === receiptUuid.toLowerCase())) return true;
    const totalPages = pageCount(data);
    page += 1;
    if (rows.length < 50 || (totalPages != null && page >= totalPages) || page > 40) return false;
  }
}

async function requireUser(token: unknown) {
  const user = await findLogin(token);
  if (!user) return null;
  return user;
}

export async function currentEvotorDevice(params: Record<string, unknown>) {
  const user = await requireUser(params.token);
  if (!user) return { success: false, message: "Неверный токен" };

  if (!user.deviceId) return { success: true, data: { device_id: null, name: null } };
  const device = await prisma.t_device.findUnique({ where: { id: user.deviceId } });
  if (!device) return { success: true, data: { device_id: null, name: null } };
  return { success: true, data: { device_id: device.id, name: device.name } };
}

export async function listEvotorDevices(params: Record<string, unknown>) {
  const user = await requireUser(params.token);
  if (!user) return { success: false, message: "Неверный токен" };

  try {
    const { userId } = evotorConfig();
    const remote = asRows(await evotorFetch(`/api/v3/market/user/${encodeURIComponent(userId)}/devices`, { method: "GET" }));
    for (const row of remote) {
      const deviceId = textOf(row.deviceId);
      const shopId = textOf(row.shopId);
      if (!deviceId || !shopId) continue;
      const existing = await prisma.t_device.findUnique({ where: { deviceId } });
      const data = {
        shopId,
        name: textOf(row.name) || null,
        cloudId: textOf(row.id) || null,
      };
      if (existing) await prisma.t_device.update({ where: { id: existing.id }, data });
      else await prisma.t_device.create({ data: { id: randomUUID(), deviceId, ...data } });
    }

    const division = user.division ? { division: { contains: user.division } } : {};
    const [devices, people] = await Promise.all([
      prisma.t_device.findMany({ orderBy: { name: "asc" } }),
      prisma.t_logins.findMany({
        where: division,
        orderBy: { name: "asc" },
        select: { id: true, name: true, role: true, deviceId: true },
      }),
    ]);
    return {
      success: true,
      data: {
        devices: devices.map((row) => ({
          id: row.id,
          device_id: row.deviceId,
          shop_id: row.shopId,
          name: row.name,
          cloud_id: row.cloudId,
        })),
        users: people.map((person) => ({
          id: person.id,
          name: person.name,
          role: person.role,
          device_id: person.deviceId,
        })),
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`[evotor] devices failed ${message}`);
    return { success: false, message };
  }
}

export async function setUserDevice(params: Record<string, unknown>) {
  const user = await requireUser(params.token);
  if (!user) return { success: false, message: "Неверный токен" };

  const userId = isGuid(params.user_id) ? params.user_id.trim() : "";
  if (!userId) return { success: false, message: "Не указан сотрудник" };

  const person = await prisma.t_logins.findUnique({ where: { id: userId }, select: { id: true, division: true } });
  if (!person) return { success: false, message: "Сотрудник не найден" };
  if (user.division && !(person.division ?? "").includes(user.division)) {
    return { success: false, message: "Сотрудник не найден" };
  }

  const raw = typeof params.device_id === "string" ? params.device_id.trim() : "";
  if (!raw) {
    await prisma.t_logins.update({ where: { id: userId }, data: { deviceId: null } });
    return { success: true, data: { user_id: userId, device_id: null } };
  }
  if (!isGuid(raw)) return { success: false, message: "Неверная касса" };
  const device = await prisma.t_device.findUnique({ where: { id: raw } });
  if (!device) return { success: false, message: "Касса не найдена" };

  await prisma.t_logins.update({ where: { id: userId }, data: { deviceId: device.id } });
  return { success: true, data: { user_id: userId, device_id: device.id } };
}

export async function createEvotorOrder(params: Record<string, unknown>) {
  const user = await requireUser(params.token);
  if (!user) return { success: false, message: "Неверный токен" };

  const invoiceId = isGuid(params.invoice_id) ? params.invoice_id.trim() : "";
  if (!invoiceId) return { success: false, message: "Не указана заявка" };

  const order = await prisma.t_orders.findFirst({ where: { id: invoiceId } });
  if (!order) return { success: false, message: "Заявка не найдена" };

  if (!user.deviceId) return { success: false, message: "Касса не назначена" };
  const device = await prisma.t_device.findUnique({ where: { id: user.deviceId } });
  if (!device) return { success: false, message: "Касса не назначена" };

  try {
    if (order.receiptUuid) {
      const waiting = await pendingReceipt(order.receiptUuid);
      if (waiting) {
        return { success: true, data: { receipt_uuid: order.receiptUuid, status: "waiting" } };
      }
    }

    const positions = positionsOf(order.works);
    if (positions.length === 0) return { success: false, message: "В табличной части нет тарифа для оплаты" };

    const receiptUuid = randomUUID();
    await evotorFetch("/api/v1/orders/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        receipt_uuid: receiptUuid,
        device_id: device.deviceId,
        shop_id: device.shopId,
        operation_type: "SELL",
        positions,
      }),
    });
    await prisma.t_orders.update({
      where: { id_licId: { id: order.id, licId: order.licId } },
      data: { receiptUuid },
    });
    console.log(`[evotor] invoice=${invoiceId} user=${user.name ?? ""} receipt=${receiptUuid}`);
    return { success: true, data: { receipt_uuid: receiptUuid, status: "waiting" } };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`[evotor] invoice=${invoiceId} failed ${message}`);
    return { success: false, message };
  }
}

export async function checkEvotorStatus(params: Record<string, unknown>) {
  const user = await requireUser(params.token);
  if (!user) return { success: false, message: "Неверный токен" };

  const invoiceId = isGuid(params.invoice_id) ? params.invoice_id.trim() : "";
  if (!invoiceId) return { success: false, message: "Не указана заявка" };

  const order = await prisma.t_orders.findFirst({
    where: { id: invoiceId },
    select: { receiptUuid: true },
  });
  if (!order) return { success: false, message: "Заявка не найдена" };
  if (!order.receiptUuid) return { success: false, message: "Оплата не найдена" };

  try {
    const waiting = await pendingReceipt(order.receiptUuid);
    return {
      success: true,
      data: {
        receipt_uuid: order.receiptUuid,
        status: waiting ? "waiting" : "paid",
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`[evotor] status invoice=${invoiceId} failed ${message}`);
    return { success: false, message };
  }
}
