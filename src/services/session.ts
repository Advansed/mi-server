import { randomUUID } from "node:crypto";
import { findLogin } from "../auth";
import { prisma } from "../db";

export async function login(params: Record<string, unknown>) {
  const name = typeof params.login === "string" ? params.login : null;
  const password = typeof params.password === "string" ? params.password : null;
  if (!name || !password) {
    console.log("[auth] login rejected: пустой логин или пароль");
    return { success: false, message: "Не заполнен логин или пароль" };
  }

  console.log(`[auth] login user=${name}`);
  const user = await prisma.t_logins.findFirst({ where: { name } });
  if (!user) {
    console.log(`[auth] login failed user=${name}: не найден`);
    return { success: false, message: "Пользователь не найден" };
  }
  if ((user.password ?? "") !== password) {
    console.log(`[auth] login failed user=${name}: пароль`);
    return { success: false, message: "Пароль не верный" };
  }

  const token = randomUUID();
  const updated = await prisma.t_logins.update({
    where: { id: user.id },
    data: { token },
  });

  console.log(`[auth] login ok user=${updated.name ?? ""} role=${updated.role ?? ""}`);
  return {
    success: true,
    data: {
      id: updated.id,
      name: updated.name,
      role: updated.role,
      image: updated.image,
      token: updated.token,
      device_id: updated.deviceId,
    },
  };
}

export async function openSession(params: Record<string, unknown>) {
  if (params.token == null) return { success: false, message: "Не верный токен" };
  const user = await findLogin(params.token);
  if (!user) return { success: false, message: "Токен не найден или невалиден" };

  const row = await prisma.t_session.create({
    data: { userId: user.id, openDate: new Date() },
  });
  return {
    success: true,
    data: { id: row.id, user_id: row.userId, open_date: row.openDate, close_date: row.closeDate },
  };
}

export async function closeSession(params: Record<string, unknown>) {
  if (params.token == null) return { success: false, message: "Не верный токен" };
  const user = await findLogin(params.token);
  if (!user) return { success: false, message: "Токен не найден или невалиден" };

  const sessionId = params.id == null || params.id === "" ? null : String(params.id);
  const row = sessionId
    ? await prisma.t_session.findFirst({
        where: { id: sessionId, userId: user.id },
      })
    : await prisma.t_session.findFirst({
        where: { userId: user.id, closeDate: null },
        orderBy: { openDate: "desc" },
      });
  if (!row) return { success: false, message: "Сессия не найдена" };
  if (row.closeDate) return { success: false, message: "Смена уже закрыта" };

  const updated = await prisma.t_session.update({
    where: { id: row.id },
    data: { closeDate: new Date() },
  });
  return {
    success: true,
    data: {
      id: updated.id,
      user_id: updated.userId,
      open_date: updated.openDate,
      close_date: updated.closeDate,
    },
  };
}

export async function getSession(params: Record<string, unknown>) {
  if (params.token == null) return { success: false, message: "Не верный токен" };
  const user = await findLogin(params.token);
  if (!user) return { success: false, message: "Токен не найден или невалиден" };

  const row = await prisma.t_session.findFirst({
    where: { userId: user.id, closeDate: null },
    orderBy: { openDate: "desc" },
  });
  if (!row) return { success: true, data: null };
  return {
    success: true,
    data: { id: row.id, user_id: row.userId, open_date: row.openDate, close_date: row.closeDate },
  };
}
