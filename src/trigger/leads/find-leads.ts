import { logger, schedules, task } from "@trigger.dev/sdk";
import { isRelevant, isShop, judgeWebsite, searchPlaces, type Place } from "./places.js";
import { createTask, getProjectTasks, type WsConfig } from "./worksection.js";

// ── Настройки ────────────────────────────────────────────────

const CITIES = [
  "Київ", "Львів", "Одеса", "Дніпро", "Харків", "Запоріжжя",
  "Вінниця", "Івано-Франківськ", "Полтава", "Чернівці", "Ужгород",
  "Тернопіль", "Рівне", "Луцьк", "Житомир", "Хмельницький",
  "Черкаси", "Біла Церква",
];
const CITIES_PER_WEEK = 5;

type Segment = "Ремонт" | "Дизайн";
const QUERIES: { segment: Segment; q: string }[] = [
  { segment: "Ремонт", q: "ремонт квартир під ключ" },
  { segment: "Ремонт", q: "ремонт квартир под ключ" },
  { segment: "Ремонт", q: "ремонтна бригада" },
  { segment: "Ремонт", q: "оздоблювальні роботи квартир" },
  { segment: "Ремонт", q: "євроремонт" },
  { segment: "Дизайн", q: "дизайн інтер'єру студія" },
  { segment: "Дизайн", q: "дизайнер інтер'єру" },
];

const DEFAULT_MAX_LEADS = 20;

// ── Вспомогательное ─────────────────────────────────────────

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

/** Номер недели с начала эпохи — чтобы каждую неделю брать новые города. */
function citiesForThisWeek(now = new Date()): string[] {
  const week = Math.floor(now.getTime() / (7 * 24 * 3600 * 1000));
  const start = (week * CITIES_PER_WEEK) % CITIES.length;
  return Array.from({ length: CITIES_PER_WEEK }, (_, i) => CITIES[(start + i) % CITIES.length]);
}

const normName = (s: string) =>
  s.toLowerCase().replace(/["«»'’`]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const phoneKey = (s: string) => s.replace(/\D/g, "").slice(-9);

/** Ключи уже существующих лидов: Google ID, телефоны, названия. */
function existingKeys(tasks: { name: string; text?: string }[]) {
  const ids = new Set<string>();
  const phones = new Set<string>();
  const names = new Set<string>();
  for (const t of tasks) {
    const title = t.name.replace(/^\[[^\]]*\]\s*/, "").split(" — ")[0];
    names.add(normName(title));
    const text = t.text ?? "";
    for (const m of text.matchAll(/Google ID:\s*(\S+)/g)) ids.add(m[1]);
    for (const m of text.matchAll(/\+?\d[\d\s()-]{8,}\d/g)) phones.add(phoneKey(m[0]));
  }
  return { ids, phones, names };
}

function whyNeedsSite(p: Place, verdict: ReturnType<typeof judgeWebsite>): string {
  const social = p.reviews >= 5
    ? `${p.reviews} отзывов${p.rating ? `, рейтинг ${p.rating}★` : ""} на Google Maps — клиенты активно находят компанию`
    : "компания есть на Google Maps";
  if (verdict.kind === "none") {
    return `Сайта нет: ${social}, но из карточки им некуда перейти, чтобы посмотреть портфолио, цены и оставить заявку. Предложить сайт-портфолио с калькулятором и формой заявки.`;
  }
  return `Вместо сайта указан ${verdict.kind === "weak" ? verdict.host : "сторонний ресурс"}: ${social}, но нет собственной страницы с портфолио, ценами и формой заявки. Предложить полноценный сайт.`;
}

type Lead = { place: Place; segment: Segment; city: string; title: string; text: string };

// ── Основная логика ─────────────────────────────────────────

async function findLeads(opts: { dryRun: boolean; maxLeads: number; cities?: string[] }) {
  const placesKey = requireEnv("GOOGLE_PLACES_API_KEY");
  const ws: WsConfig = {
    accountUrl: requireEnv("WORKSECTION_ACCOUNT_URL"),
    apiKey: requireEnv("WORKSECTION_API_KEY"),
    projectId: requireEnv("WORKSECTION_PROJECT_ID"),
    assigneeEmail: process.env.WORKSECTION_ASSIGNEE_EMAIL || undefined,
  };

  const cities = opts.cities?.length ? opts.cities : citiesForThisWeek();
  logger.info("Cities this run", { cities });

  const existing = existingKeys(await getProjectTasks(ws));
  logger.info("Existing tasks loaded", { names: existing.names.size });

  const seen = new Set<string>();
  const candidates: Lead[] = [];
  let searched = 0;
  let skippedRealSite = 0;
  let skippedDuplicate = 0;
  let skippedClosed = 0;
  let skippedShop = 0;
  let skippedOffTopic = 0;

  for (const city of cities) {
    for (const { segment, q } of QUERIES) {
      const query = `${q} ${city}`;
      let places: Place[];
      try {
        places = await searchPlaces(placesKey, query);
      } catch (err) {
        // Один упавший запрос не должен ронять весь запуск.
        logger.error("Places search failed", { query, error: String(err) });
        continue;
      }
      searched++;

      for (const p of places) {
        if (seen.has(p.id)) continue;
        seen.add(p.id);

        if (p.status && p.status !== "OPERATIONAL") { skippedClosed++; continue; }
        if (isShop(p)) { skippedShop++; continue; }
        if (!isRelevant(p, segment)) { skippedOffTopic++; continue; }

        const verdict = judgeWebsite(p.website);
        if (verdict.kind === "real") { skippedRealSite++; continue; }

        if (
          existing.ids.has(p.id) ||
          existing.names.has(normName(p.name)) ||
          (p.phone && existing.phones.has(phoneKey(p.phone)))
        ) { skippedDuplicate++; continue; }

        const title = `[${segment}] ${p.name} — ${city}`;
        const text = [
          `Тип: ${segment === "Ремонт" ? "ремонт под ключ" : "дизайн интерьера"}`,
          `Город: ${city}`,
          `Адрес: ${p.address || "—"}`,
          `Сайт: ${verdict.kind === "none" ? "нет сайта" : `${p.website} (не полноценный сайт)`}`,
          `Телефон: ${p.phone ?? "—"}`,
          `Google Maps: ${p.mapsUrl ?? "—"}`,
          `Рейтинг: ${p.rating ?? "—"} (${p.reviews} отзывов)`,
          `Почему нужен сайт: ${whyNeedsSite(p, verdict)}`,
          `Источник: Google Maps, запрос «${query}»`,
          `Найдено: ${new Date().toISOString().slice(0, 10)}`,
          `Google ID: ${p.id}`,
        ].join("\n");

        candidates.push({ place: p, segment, city, title, text });
      }
    }
  }

  // Внутри сегмента: сначала с телефоном, затем по числу отзывов (самые «живые»).
  const rank = (a: Lead, b: Lead) =>
    Number(!!b.place.phone) - Number(!!a.place.phone) || b.place.reviews - a.place.reviews;
  const bySegment: Record<Segment, Lead[]> = {
    Ремонт: candidates.filter((c) => c.segment === "Ремонт").sort(rank),
    Дизайн: candidates.filter((c) => c.segment === "Дизайн").sort(rank),
  };
  // Поровну из двух сегментов (по очереди); если одного не хватает — добираем другим.
  const picked: Lead[] = [];
  for (let i = 0; picked.length < opts.maxLeads; i++) {
    const r = bySegment.Ремонт[i];
    const d = bySegment.Дизайн[i];
    if (!r && !d) break;
    if (r) picked.push(r);
    if (d && picked.length < opts.maxLeads) picked.push(d);
  }

  const created: string[] = [];
  const failed: string[] = [];
  for (const lead of picked) {
    if (opts.dryRun) { created.push(lead.title); continue; }
    try {
      await createTask(ws, lead.title, lead.text);
      created.push(lead.title);
    } catch (err) {
      logger.error("Worksection create failed", { title: lead.title, error: String(err) });
      failed.push(lead.title);
    }
  }

  const summary = {
    dryRun: opts.dryRun,
    cities,
    searches: searched,
    candidates: candidates.length,
    created: created.length,
    failed: failed.length,
    skippedRealSite,
    skippedDuplicate,
    skippedClosed,
    skippedShop,
    skippedOffTopic,
    bySegment: { Ремонт: bySegment.Ремонт.length, Дизайн: bySegment.Дизайн.length },
    titles: created,
  };
  logger.info(created.length ? "Leads done" : "No new leads this run", summary);
  return summary;
}

// ── Задачи Trigger.dev ──────────────────────────────────────

/** Каждый понедельник в 08:00 по Софии. */
export const weeklyLeads = schedules.task({
  id: "weekly-leads",
  cron: { pattern: "0 8 * * 1", timezone: "Europe/Sofia", window: "5m" },
  run: async () => findLeads({ dryRun: false, maxLeads: DEFAULT_MAX_LEADS }),
});

/** Ручной запуск для тестов. По умолчанию dryRun — ничего не пишет в Worksection. */
export const findLeadsManual = task({
  id: "find-leads-manual",
  run: async (payload: { dryRun?: boolean; maxLeads?: number; cities?: string[] }) =>
    findLeads({
      dryRun: payload.dryRun ?? true,
      maxLeads: payload.maxLeads ?? DEFAULT_MAX_LEADS,
      cities: payload.cities,
    }),
});
