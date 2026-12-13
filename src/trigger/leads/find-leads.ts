import { logger, schedules, task } from "@trigger.dev/sdk";
import { isRelevant, isRelevantText, isShop, judgeWebsite, searchPlaces, type Place } from "./places.js";
import { parseSocialProfile, SerpBudget, serpSearch, type SocialProfile } from "./serp.js";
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

// Поиск профилей в Instagram через Google (SerpAPI): один запрос на город и сегмент.
const SOCIAL_QUERIES: { segment: Segment; q: string }[] = [
  { segment: "Ремонт", q: "site:instagram.com ремонт квартир під ключ" },
  { segment: "Дизайн", q: "site:instagram.com дизайн інтер'єру" },
];

const DEFAULT_MAX_LEADS = 20;
// Лимит запросов SerpAPI за запуск (~100 в месяц при еженедельном запуске).
const DEFAULT_SERP_MAX_SEARCHES = 25;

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

/** Аккаунт из ссылки на Instagram/Facebook (для дедупликации). */
function socialHandles(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:instagram|facebook)\.com\/(?:people\/[^/\s]+\/|pages\/[^/\s]+\/)?([A-Za-z0-9._-]+)/gi)) {
    out.push(m[1].toLowerCase());
  }
  return out;
}

/** Ключи уже существующих лидов: Google ID, телефоны, названия, аккаунты соцсетей. */
function existingKeys(tasks: { name: string; text?: string }[]) {
  const ids = new Set<string>();
  const phones = new Set<string>();
  const names = new Set<string>();
  const handles = new Set<string>();
  for (const t of tasks) {
    const title = t.name.replace(/^\[[^\]]*\]\s*/, "").split(" — ")[0];
    names.add(normName(title));
    const text = t.text ?? "";
    for (const m of text.matchAll(/Google ID:\s*(\S+)/g)) ids.add(m[1]);
    for (const m of text.matchAll(/\+?\d[\d\s()-]{8,}\d/g)) phones.add(phoneKey(m[0]));
    for (const h of socialHandles(text)) handles.add(h);
  }
  return { ids, phones, names, handles };
}

// Слова, по которым нельзя узнать конкретную компанию (для поиска её соцсетей).
const GENERIC_WORDS = new Set([
  "ремонт", "ремонту", "ремонти", "квартир", "квартиры", "квартири", "ключ", "під", "под",
  "дизайн", "дизайну", "дизайнер", "дизайнера", "інтерєру", "интерьера", "інтерєрів", "интерьеров",
  "студія", "студия", "studio", "design", "interior", "бригада", "компанія", "компания",
  "будівництво", "строительство", "оздоблювальні", "отделочные", "роботи", "работы",
  "комплексний", "комплексный", "євроремонт", "евроремонт", "group", "буд", "майстер", "мастер",
]);
function distinctiveWords(name: string): string[] {
  return normName(name).split(" ").filter((w) => w.length >= 4 && !GENERIC_WORDS.has(w));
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

type Lead = {
  segment: Segment;
  city: string;
  name: string;
  phone: string | null;
  query: string;
  place?: Place;          // лид из Google Maps
  social?: SocialProfile; // профиль Instagram/Facebook (свой лид или найденный для Maps)
};

const today = () => new Date().toISOString().slice(0, 10);

function leadTitle(l: Lead) {
  // Для Instagram-лидов добавляем @аккаунт: названия в соцсетях часто безликие («ДИЗАЙН ІНТЕРʼЄРУ»).
  const name = l.place ? l.name : `${l.name} (@${l.social!.handle})`;
  return `[${l.segment}] ${name} — ${l.city}`;
}

function leadText(l: Lead): string {
  const type = `Тип: ${l.segment === "Ремонт" ? "ремонт под ключ" : "дизайн интерьера"}`;
  const socialLine = `Instagram / Facebook: ${l.social ? l.social.url : "—"}`;
  if (l.place) {
    const p = l.place;
    const verdict = judgeWebsite(p.website);
    return [
      type,
      `Город: ${l.city}`,
      `Адрес: ${p.address || "—"}`,
      `Сайт: ${verdict.kind === "none" ? "нет сайта" : `${p.website} (не полноценный сайт)`}`,
      `Телефон: ${p.phone ?? "—"}`,
      socialLine,
      `Google Maps: ${p.mapsUrl ?? "—"}`,
      `Рейтинг: ${p.rating ?? "—"} (${p.reviews} отзывов)`,
      `Почему нужен сайт: ${whyNeedsSite(p, verdict)}`,
      `Источник: Google Maps, запрос «${l.query}»`,
      `Найдено: ${today()}`,
      `Google ID: ${p.id}`,
    ].join("\n");
  }
  const s = l.social!;
  return [
    type,
    `Город: ${l.city}`,
    `Сайт: нет сайта`,
    `Телефон: ${s.phone ?? "—"}${s.phone ? " (из выдачи поиска)" : ""}`,
    socialLine,
    `Описание из выдачи: ${s.snippet || "—"}`,
    `Почему нужен сайт: Компания работает только через ${s.network} — нет своей страницы с портфолио, ценами и формой заявки, а в поиске Google и на Картах её почти не видно. Предложить сайт-портфолио с формой заявки (можно написать в Direct).`,
    `Источник: ${s.network} через поиск Google, запрос «${l.query}»`,
    `Найдено: ${today()}`,
  ].join("\n");
}

// ── Основная логика ─────────────────────────────────────────

async function findLeads(opts: {
  dryRun: boolean;
  maxLeads: number;
  cities?: string[];
  serpMaxSearches?: number;
}) {
  const placesKey = requireEnv("GOOGLE_PLACES_API_KEY");
  // SerpAPI необязателен: без ключа работаем только по Google Maps.
  const serpKey = process.env.SERPAPI_API_KEY || undefined;
  const serpLimit = opts.serpMaxSearches ?? (Number(process.env.SERPAPI_MAX_SEARCHES) || DEFAULT_SERP_MAX_SEARCHES);
  const budget = new SerpBudget(serpKey ? serpLimit : 0);
  if (!serpKey) logger.warn("SERPAPI_API_KEY is not set — Instagram search and enrichment are skipped");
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

        const site = judgeWebsite(p.website).kind === "weak" ? p.website ?? "" : "";
        if (socialHandles(site).some((h) => existing.handles.has(h))) { skippedDuplicate++; continue; }

        candidates.push({ place: p, segment, city, name: p.name, phone: p.phone, query });
      }
    }
  }

  // ── Instagram через Google (SerpAPI) ──
  const socialCandidates: Lead[] = [];
  const seenHandles = new Set<string>();
  const mapsNames = new Set(candidates.map((c) => normName(c.name)));
  // Аккаунты, которые лиды из Maps указали вместо сайта, — те же компании.
  const mapsHandles = new Set(candidates.flatMap((c) => socialHandles(c.place?.website ?? "")));
  let serpErrors = 0;
  for (const city of cities) {
    for (const { segment, q } of SOCIAL_QUERIES) {
      if (!budget.take()) break;
      const query = `${q} ${city}`;
      let results;
      try {
        results = await serpSearch(serpKey!, query);
      } catch (err) {
        serpErrors++;
        logger.error("SerpAPI search failed", { query, error: String(err) });
        continue;
      }
      for (const r of results) {
        const s = parseSocialProfile(r);
        if (!s || seenHandles.has(s.handle)) continue;
        seenHandles.add(s.handle);
        if (!isRelevantText(s.name, `${s.handle} ${s.snippet}`, segment)) { skippedOffTopic++; continue; }
        if (
          existing.handles.has(s.handle) ||
          mapsHandles.has(s.handle) ||
          existing.names.has(normName(s.name)) ||
          mapsNames.has(normName(s.name)) ||
          (s.phone && existing.phones.has(phoneKey(s.phone)))
        ) { skippedDuplicate++; continue; }
        socialCandidates.push({ segment, city, name: s.name, phone: s.phone, query, social: s });
      }
    }
  }

  // ── Отбор: поровну по сегментам, внутри сегмента — по очереди Maps и Instagram ──
  // Maps: сначала с телефоном, затем по числу отзывов. Instagram: сначала с телефоном.
  const rankMaps = (a: Lead, b: Lead) =>
    Number(!!b.phone) - Number(!!a.phone) || b.place!.reviews - a.place!.reviews;
  const rankSocial = (a: Lead, b: Lead) => Number(!!b.phone) - Number(!!a.phone);
  const interleave = (a: Lead[], b: Lead[]) =>
    Array.from({ length: Math.max(a.length, b.length) }, (_, i) => [a[i], b[i]])
      .flat()
      .filter((x): x is Lead => !!x);
  const pool = (seg: Segment) =>
    interleave(
      candidates.filter((c) => c.segment === seg).sort(rankMaps),
      socialCandidates.filter((c) => c.segment === seg).sort(rankSocial),
    );
  const bySegment: Record<Segment, Lead[]> = { Ремонт: pool("Ремонт"), Дизайн: pool("Дизайн") };
  // Общая очередь: поровну из двух сегментов (по очереди); если одного не хватает — добираем другим.
  const queue = interleave(bySegment.Ремонт, bySegment.Дизайн);
  let picked: Lead[] = queue.slice(0, opts.maxLeads);

  // ── Дополнение контактов: ищем Instagram/Facebook для лидов из Maps ──
  let enriched = 0;
  for (const lead of picked) {
    if (!lead.place || lead.social || budget.left === 0) continue;
    if (judgeWebsite(lead.place.website).kind === "weak") continue; // соцсеть уже указана вместо сайта
    const words = distinctiveWords(lead.name);
    if (!words.length) continue; // «Ремонт під ключ» — по такому названию компанию не найти
    budget.take();
    const query = `"${lead.name}" ${lead.city} (site:instagram.com OR site:facebook.com)`;
    try {
      const results = await serpSearch(serpKey!, query);
      for (const r of results) {
        const s = parseSocialProfile(r);
        if (!s) continue;
        const hay = `${normName(s.name)} ${normName(s.snippet)}`;
        const samePhone = !!s.phone && !!lead.phone && phoneKey(s.phone) === phoneKey(lead.phone);
        if (samePhone || words.some((w) => hay.includes(w))) {
          lead.social = s;
          enriched++;
          break;
        }
      }
    } catch (err) {
      serpErrors++;
      logger.error("SerpAPI enrichment failed", { name: lead.name, error: String(err) });
    }
  }

  // Если для лида из Maps нашёлся Instagram, который уже стоит в списке отдельным лидом, —
  // убираем дубль и добираем следующих из очереди (без дополнения контактов).
  const handleOf = (l: Lead) => l.social?.handle;
  const usedHandles = new Set(picked.filter((l) => l.place).map(handleOf).filter(Boolean));
  const before = picked.length;
  picked = picked.filter((l) => l.place || !usedHandles.has(handleOf(l)));
  skippedDuplicate += before - picked.length;
  for (const l of queue.slice(opts.maxLeads)) {
    if (picked.length >= opts.maxLeads) break;
    if (!l.place && usedHandles.has(handleOf(l))) continue;
    picked.push(l);
  }

  const created: string[] = [];
  const failed: string[] = [];
  for (const lead of picked) {
    const title = leadTitle(lead);
    if (opts.dryRun) { created.push(title); continue; }
    try {
      await createTask(ws, title, leadText(lead));
      created.push(title);
    } catch (err) {
      logger.error("Worksection create failed", { title, error: String(err) });
      failed.push(title);
    }
  }

  const summary = {
    dryRun: opts.dryRun,
    cities,
    searches: searched,
    candidates: candidates.length,
    socialCandidates: socialCandidates.length,
    serp: { enabled: !!serpKey, used: budget.used, limit: budget.limit, errors: serpErrors, enriched },
    created: created.length,
    failed: failed.length,
    skippedRealSite,
    skippedDuplicate,
    skippedClosed,
    skippedShop,
    skippedOffTopic,
    bySegment: { Ремонт: bySegment.Ремонт.length, Дизайн: bySegment.Дизайн.length },
    titles: created,
    // В dryRun — тексты первых задач, чтобы проверить формат.
    ...(opts.dryRun ? { preview: picked.slice(0, 20).map((l) => ({ title: leadTitle(l), text: leadText(l) })) } : {}),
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
  run: async (payload: { dryRun?: boolean; maxLeads?: number; cities?: string[]; serpMaxSearches?: number }) =>
    findLeads({
      dryRun: payload.dryRun ?? true,
      maxLeads: payload.maxLeads ?? DEFAULT_MAX_LEADS,
      cities: payload.cities,
      serpMaxSearches: payload.serpMaxSearches,
    }),
});
