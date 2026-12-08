import { randomUUID } from "node:crypto";
import { findLogin } from "../auth";
import { prisma } from "../db";
import { isGuid } from "../guid";
import { dateOnly, parseJson } from "../json";
import { accountByCode } from "../sql/vesta";

type ActMrrEquipment = {
  equip_id: string;
  model: string;
  number: string;
  seal: string;
  amount: string;
  conclusion: string;
  verify_date: string;
  flow: string;
};

function asObj(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v).trim();
}

function normKey(v: unknown): string {
  return str(v).toLowerCase().replace(/\s+/g, "");
}

function worksList(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    for (const key of ["works", "work_list", "jobs", "services_list"]) {
      if (Array.isArray(obj[key])) return obj[key] as unknown[];
    }
  }
  return [];
}

function counterNumber(c: Record<string, unknown>): string {
  return str(c.number ?? c.code ?? c.counter ?? c.num ?? c.serial);
}

function counterLabel(c: Record<string, unknown>): string {
  return normKey(c.tip ?? c.type ?? c.name ?? c.title ?? c.model);
}

function toIsoDate(v: string): string {
  const s = str(v);
  if (!s) return "";
  const dmy = s.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return s;
}

function findCounter(
  counters: unknown[],
  number: string,
  modelHint = ""
): Record<string, unknown> | null {
  const byNumber = normKey(number);
  if (byNumber) {
    for (const raw of counters) {
      const c = asObj(raw);
      if (normKey(counterNumber(c)) === byNumber) return c;
    }
  }

  const byModel = normKey(modelHint);
  if (!byModel) return null;
  const modelMatches = counters
    .map((raw) => asObj(raw))
    .filter((c) => {
      const label = counterLabel(c);
      return label && (label === byModel || label.includes(byModel) || byModel.includes(label));
    });
  return modelMatches.length === 1 ? modelMatches[0] : null;
}

function dateText(value: unknown): string {
  if (typeof value === "number") return "";
  const text = str(value);
  if (!text || text === "0" || /^\d$/.test(text)) return "";
  return text;
}

function counterVerifyDate(c: Record<string, unknown>): string {
  const raw = [c.poverka_date, c.p_data, c.verify_date, c.verifyDate, c.poverka].map(dateText).find(Boolean);
  return toIsoDate(raw ?? "");
}

/** Строки приборов для черновика actmrr: works заявки + counters ЛС. */
async function buildActMrrEquipments(order: {
  works: string | null;
  lic: string | null;
}): Promise<ActMrrEquipment[]> {
  const works = worksList(parseJson(order.works));
  if (!works.length) return [];

  let counters: unknown[] = [];
  const licCode = str(order.lic);
  if (licCode) {
    try {
      const lic = await accountByCode(licCode, "uniq");
      if (lic && Array.isArray((lic as { counters?: unknown[] }).counters)) {
        counters = (lic as { counters: unknown[] }).counters;
      }
    } catch {
      counters = [];
    }
  }

  return works.map((raw) => {
    const w = asObj(raw);
    const workNumber = str(w.number ?? w.num ?? w.serial ?? w.code);
    const workModel = str(
      w.equipment ?? w.equipments ?? w.equipment_name ?? w.equip_name ?? w.model ?? w.name ?? w.title ?? w.mark
    );
    const matched = findCounter(counters, workNumber, workModel);
    const number = workNumber || (matched ? counterNumber(matched) : "");
    const amount = matched ? str(matched.predIndice ?? matched.indice ?? matched.value ?? matched.indication) : "";
    return {
      equip_id: str(w.id ?? w.equip_id ?? w.equipment_id ?? matched?.counterId ?? matched?.id),
      model: workModel || str(matched?.tip ?? matched?.name ?? matched?.model),
      number,
      seal: str(matched?.seal ?? matched?.seal_number ?? ""),
      amount,
      conclusion: "",
      verify_date: matched ? counterVerifyDate(matched) : "",
      flow: str(matched?.flow ?? matched?.direction ?? ""),
    };
  });
}

const ACT_PREFIX: Record<string, string> = {
  actbr: "АКТ-01",
  actmr: "АКТ-02",
  actms: "АКТ-03",
  actplomb: "АКТ-04",
  actsf: "АКТ-05",
  actsge: "АКТ-06",
  actda: "АКТ-07",
  actmrr: "АКТ-08",
  actdo: "АКТ-09",
  predp: "АКТ-10",
  actaad: "АКТ-11",
  actwc: "АКТ-12",
};

const ACT_TITLE: Record<string, string> = {
  actbr: "Акт замены АКБ счетчика",
  actmi: "Акт установки газового счетчика",
  actmr: "Акт замены прибора учета",
  actplomb: "Акт пломбирования",
  actsf: "Акт снятия пломбы",
  actsge: "Акт снятия/ограничения подачи газа",
  actda: "Акт недопуска для проведения проверки (отключения)",
  actmrr: "Акт снятия показаний",
  actdo: "Акт наряд на отключение (Ф29Э)",
  predp: "Предписание",
  actaad: "Акт проверки газифицированного объекта (ААД)",
  actwc: "Акт выполненных работ",
  work_completed_to: "Акт выполненных работ ТО",
};

export async function nextActNumber(actType: string) {
  const prefix = ACT_PREFIX[actType] ?? "АКТ-00";
  const rows = await prisma.d_acts.findMany({
    where: { type: actType, actNumber: { startsWith: `${prefix}-` } },
    select: { actNumber: true },
  });
  let max = 0;
  for (const row of rows) {
    const n = Number.parseInt(row.actNumber.slice(7), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${prefix}-${String(max + 1).padStart(4, "0")}`;
}

function actPayload(row: {
  id: string;
  type: string;
  invoiceId: string;
  licId: string | null;
  actNumber: string;
  actDate: Date;
  createdAt: Date;
  updatedAt: Date;
  status: string;
  title: string;
  documentScanPath: string | null;
  details: string | null;
}) {
  return {
    id: row.id,
    type: row.type,
    invoice_id: row.invoiceId,
    lic_id: row.licId,
    act_number: row.actNumber,
    act_date: dateOnly(row.actDate),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    status: row.status,
    title: row.title,
    document_scan_path: row.documentScanPath,
    details: parseJson(row.details),
  };
}

export async function getAct(params: Record<string, unknown>) {
  const user = await findLogin(params.token);
  if (!user) return { success: false, message: "Неверный токен" };

  if (isGuid(params.act_id)) {
    const row = await prisma.d_acts.findUnique({ where: { id: params.act_id.trim() } });
    if (!row) return { success: false, message: "Акт не найден" };
    return { success: true, data: actPayload(row) };
  }

  if (isGuid(params.invoice_id) && typeof params.act_type === "string" && params.act_type) {
    if (!isGuid(params.lic_id)) return { success: false, message: "Не указано задание" };
    const order = await prisma.t_orders.findUnique({
      where: { id_licId: { id: params.invoice_id.trim(), licId: params.lic_id.trim() } },
    });
    if (!order) return { success: false, message: "Заявка не найдена" };

    const now = new Date();
    const actType = params.act_type;
    const equipments =
      actType === "actmrr" ? await buildActMrrEquipments({ works: order.works, lic: order.lic }) : [];

    return {
      success: true,
      data: {
        type: actType,
        invoice_id: order.id,
        lic_id: order.licId,
        act_number: await nextActNumber(actType),
        act_date: dateOnly(now),
        created_at: now,
        updated_at: now,
        status: "draft",
        title: ACT_TITLE[actType] ?? null,
        details: [
          {
            technician_name: user.name,
            technician_position: user.role,
            executor: user.id,
            owner_name: order.applicant,
            owner_phone: order.phone,
            object_address: order.address,
            object_type: "",
            agree: null,
            ...(actType === "actmrr" ? { mr_object: "" } : {}),
            equipments,
          },
        ],
      },
    };
  }

  return { success: false, message: "Недостаточно данных. Укажите act_id или invoice_id + act_type" };
}

export async function getActs(params: Record<string, unknown>) {
  const user = await findLogin(params.token);
  if (!user) return { success: false, message: "Неверный токен" };
  if (!isGuid(params.invoice_id)) return { success: true, data: [] };

  const invoiceId = params.invoice_id.trim();
  const licId = isGuid(params.lic_id) ? params.lic_id.trim() : "";
  const rows = await prisma.d_acts.findMany({
    where: licId ? { invoiceId, licId } : { invoiceId },
    orderBy: { createdAt: "desc" },
  });
  return {
    success: true,
    data: rows.map((row) => ({
      id: row.id,
      type: row.type,
      lic_id: row.licId,
      act_number: row.actNumber,
      act_date: dateOnly(row.actDate),
      status: row.status,
      title: row.title,
      created_at: row.createdAt,
    })),
  };
}

export async function setAct(params: Record<string, unknown>) {
  const user = await findLogin(params.token);
  if (!user) return { success: false, message: "Неверный токен" };

  const actType = typeof params.type === "string" ? params.type : "";
  const invoiceId = isGuid(params.invoice_id) ? params.invoice_id.trim() : "";
  const licId = isGuid(params.lic_id) ? params.lic_id.trim() : "";
  const actNumber =
    typeof params.act_number === "string" && params.act_number
      ? params.act_number
      : await nextActNumber(actType);
  const actDate = params.act_date ? new Date(String(params.act_date)) : new Date();
  const details =
    params.details == null ? null : typeof params.details === "string" ? params.details : JSON.stringify(params.details);
  const now = new Date();

  try {
    const existing = isGuid(params.id)
      ? await prisma.d_acts.findUnique({ where: { id: params.id.trim() } })
      : null;

    if (!existing) {
      if (!licId) return { success: false, message: "Не указано задание" };
      if (!invoiceId) return { success: false, message: "Заявка не найдена" };
      const order = await prisma.t_orders.findUnique({ where: { id_licId: { id: invoiceId, licId } } });
      if (!order) return { success: false, message: "Заявка не найдена" };
    }

    const row = existing
      ? await prisma.d_acts.update({
          where: { id: existing.id },
          data: {
            actNumber,
            actDate,
            status: params.status == null ? existing.status : String(params.status),
            title: params.title == null ? existing.title : String(params.title),
            documentScanPath:
              params.document_scan_path == null ? existing.documentScanPath : String(params.document_scan_path),
            details,
            ...(licId ? { licId } : {}),
            updatedAt: now,
          },
        })
      : await prisma.d_acts.create({
          data: {
            id: randomUUID(),
            type: actType,
            invoiceId,
            licId,
            actNumber,
            actDate,
            createdAt: now,
            updatedAt: now,
            status: params.status == null ? "" : String(params.status),
            title: params.title == null ? "" : String(params.title),
            documentScanPath: params.document_scan_path == null ? null : String(params.document_scan_path),
            details,
          },
        });

    return { success: true, data: actPayload(row) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, message };
  }
}
