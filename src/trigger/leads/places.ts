// Google Places API (New) — Text Search.
// Docs: https://developers.google.com/maps/documentation/places/web-service/text-search

export type Place = {
  id: string;
  name: string;
  address: string;
  phone: string | null;
  website: string | null;
  mapsUrl: string | null;
  rating: number | null;
  reviews: number;
  status: string | null;
  primaryType: string | null;
  types: string[];
};

const FIELD_MASK = [
  "places.primaryType",
  "places.types",
  "places.id",
  "places.displayName",
  "places.formattedAddress",
  "places.nationalPhoneNumber",
  "places.internationalPhoneNumber",
  "places.websiteUri",
  "places.googleMapsUri",
  "places.rating",
  "places.userRatingCount",
  "places.businessStatus",
  "nextPageToken",
].join(",");

type RawPlace = {
  id: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  nationalPhoneNumber?: string;
  internationalPhoneNumber?: string;
  websiteUri?: string;
  googleMapsUri?: string;
  rating?: number;
  userRatingCount?: number;
  businessStatus?: string;
  primaryType?: string;
  types?: string[];
};

/** Ищет компании по текстовому запросу. maxPages × 20 результатов. */
export async function searchPlaces(
  apiKey: string,
  textQuery: string,
  maxPages = 2
): Promise<Place[]> {
  const out: Place[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < maxPages; page++) {
    const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": FIELD_MASK,
      },
      body: JSON.stringify({
        textQuery,
        languageCode: "uk",
        regionCode: "UA",
        pageSize: 20,
        ...(pageToken ? { pageToken } : {}),
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Google Places ${res.status} for "${textQuery}": ${body.slice(0, 300)}`);
    }

    const data = (await res.json()) as { places?: RawPlace[]; nextPageToken?: string };
    for (const p of data.places ?? []) {
      out.push({
        id: p.id,
        name: p.displayName?.text?.trim() ?? "(без названия)",
        address: p.formattedAddress ?? "",
        phone: p.internationalPhoneNumber ?? p.nationalPhoneNumber ?? null,
        website: p.websiteUri ?? null,
        mapsUrl: p.googleMapsUri ?? null,
        rating: p.rating ?? null,
        reviews: p.userRatingCount ?? 0,
        status: p.businessStatus ?? null,
        primaryType: p.primaryType ?? null,
        types: p.types ?? [],
      });
    }

    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }

  return out;
}

// Домены, которые НЕ являются полноценным сайтом компании.
const WEAK_SITE_HOSTS = [
  "instagram.com",
  "facebook.com",
  "fb.com",
  "m.facebook.com",
  "taplink.cc",
  "taplink.at",
  "taplink.ws",
  "linktr.ee",
  "t.me",
  "telegram.me",
  "tiktok.com",
  "youtube.com",
  "olx.ua",
  "prom.ua",
  "business.site",
  "viber.com",
  "wa.me",
];

// Магазины и салоны — не наша аудитория (им нужен интернет-магазин, а не сайт услуг).
const SHOP_NAME = /магазин|салон|центр|обо[иі]|шпалер|меблі|мебел|плитк|ламінат|ламинат|двер|вікн|окн|жалюз|ролет|сантехнік|сантехник|будмаркет|епіцентр|эпицентр|склад/i;

export function isShop(p: Place): boolean {
  const t = p.primaryType ?? "";
  if (t === "store" || t.endsWith("_store") || t === "shopping_mall") return true;
  return SHOP_NAME.test(p.name);
}

// Ремонт техники, авто, вещей — «ремонт», но не квартир.
const OFF_TOPIC_NAME = /телефон|смартфон|ноутбук|комп'?ют|компьют|планшет|самокат|бампер|авто|\bсто\b|шиномонтаж|взутт|обув|годинник|часов|холодильник|пральн|стиральн|техні|техник|ювелір|одяг\b|одежд|велосипед|валіз|чемодан|сумок|рульов|рулев|інструмент|инструмент|двигун|двигател|побут|бытов|маркет|кондиціон|кондицион|клімат|климат|iphone|apple|phone|laptop|mobil|сервісний центр|service center|оренд|аренд|подобов|посуточ|здам|сдам|хостел|hostel|apartments/i;
const OFF_TOPIC_TYPES = new Set([
  "car_repair", "car_dealer", "car_wash", "auto_parts_store", "electronics_store",
  "cell_phone_store", "shoe_store", "jewelry_store", "clothing_store",
  "lodging", "hotel", "hostel",
]);
// Признаки тематики по сегментам. Одного слова «ремонт» недостаточно.
const RENOVATION_NAME = /квартир|оздобл|отдел|під ключ|под ключ|будів|будiв|строит|бригад|євроремонт|евроремонт|нерухом|недвиж|приміщ|помещ|будин|стел|потол|штукатур|plaster|remont|build|bud\b/i;
const RENOVATION_TYPES = new Set(["general_contractor", "roofing_contractor", "painter"]);
const DESIGN_NAME = /дизайн|інтер|интер|design|interior|архіт|архит|archi|studio|студі|студи|decor|декор/i;
const DESIGN_TYPES = new Set(["interior_designer", "architect", "general_contractor"]);

/** Подходит ли место сегменту (ремонт квартир / дизайн интерьера). */
export function isRelevant(p: Place, segment: "Ремонт" | "Дизайн"): boolean {
  if (OFF_TOPIC_NAME.test(p.name)) return false;
  if (p.types.some((t) => OFF_TOPIC_TYPES.has(t))) return false;
  const [nameRe, types] =
    segment === "Ремонт" ? [RENOVATION_NAME, RENOVATION_TYPES] : [DESIGN_NAME, DESIGN_TYPES];
  return nameRe.test(p.name) || p.types.some((t) => types.has(t));
}

export type SiteVerdict =
  | { kind: "none" }
  | { kind: "weak"; host: string }
  | { kind: "real" };

/** Есть ли у компании настоящий сайт. */
export function judgeWebsite(website: string | null): SiteVerdict {
  if (!website) return { kind: "none" };
  let host: string;
  try {
    host = new URL(website).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return { kind: "none" };
  }
  const weak = WEAK_SITE_HOSTS.find((h) => host === h || host.endsWith("." + h));
  return weak ? { kind: "weak", host: weak } : { kind: "real" };
}

/**
 * Та же проверка для лидов без карточки Google Maps (профили соцсетей):
 * название не должно быть магазином или «не по теме», а в названии
 * или описании должны быть признаки сегмента.
 */
export function isRelevantText(name: string, context: string, segment: "Ремонт" | "Дизайн"): boolean {
  if (OFF_TOPIC_NAME.test(name) || SHOP_NAME.test(name)) return false;
  const re = segment === "Ремонт" ? RENOVATION_NAME : DESIGN_NAME;
  return re.test(`${name} ${context}`);
}
