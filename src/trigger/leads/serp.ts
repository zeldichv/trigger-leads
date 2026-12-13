// SerpAPI — поиск Google: профили в Instagram/Facebook и дополнение контактов.
// Docs: https://serpapi.com/search-api

export type SerpResult = { title: string; link: string; snippet: string };

/** Ограничивает число запросов к SerpAPI за один запуск (бесплатный тариф ограничен). */
export class SerpBudget {
  used = 0;
  constructor(readonly limit: number) {}
  get left() { return Math.max(0, this.limit - this.used); }
  take(): boolean {
    if (this.used >= this.limit) return false;
    this.used++;
    return true;
  }
}

/** Одна страница органической выдачи Google по Украине. */
export async function serpSearch(apiKey: string, q: string): Promise<SerpResult[]> {
  const params = new URLSearchParams({
    engine: "google",
    q,
    google_domain: "google.com.ua",
    gl: "ua",
    hl: "uk",
    api_key: apiKey,
  });
  const res = await fetch(`https://serpapi.com/search.json?${params}`);
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    organic_results?: { title?: string; link?: string; snippet?: string }[];
  };
  // Текст ошибки SerpAPI не содержит ключа; сам URL с ключом не логируем.
  if (!res.ok || data.error) {
    if (data.error?.includes("hasn't returned any results")) return [];
    throw new Error(`SerpAPI ${res.status} for "${q}": ${data.error ?? "unknown error"}`);
  }
  return (data.organic_results ?? []).map((r) => ({
    title: r.title ?? "",
    link: r.link ?? "",
    snippet: r.snippet ?? "",
  }));
}

export type SocialProfile = {
  network: "Instagram" | "Facebook";
  handle: string;   // в нижнем регистре, для дедупликации
  url: string;
  name: string;
  phone: string | null;
  snippet: string;
};

// Служебные пути — это не профили компаний.
const IG_RESERVED = new Set(["p", "reel", "reels", "explore", "stories", "tv", "accounts", "about", "directory", "popular"]);
const FB_RESERVED = new Set(["groups", "events", "watch", "marketplace", "photo", "photo.php", "story.php", "permalink.php", "hashtag", "help", "login", "share", "posts", "public"]);

/** Украинский телефон из текста сниппета: +380…, 380…, 0XX… */
export function extractPhone(text: string): string | null {
  const m = text.match(/(?:\+?38)?[\s(-]*0\d{2}[\s)-]*\d{3}[\s-]?\d{2}[\s-]?\d{2}(?!\d)/);
  return m ? m[0].replace(/^[\s-]+/, "").trim() : null;
}

/** Ссылка из выдачи → профиль компании в Instagram/Facebook, либо null. */
export function parseSocialProfile(r: SerpResult): SocialProfile | null {
  let u: URL;
  try { u = new URL(r.link); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^(www|m|web|uk-ua|ru-ru)\./, "");
  const parts = u.pathname.split("/").filter(Boolean);

  let network: SocialProfile["network"];
  let handle: string | undefined;
  if (host === "instagram.com") {
    network = "Instagram";
    if (parts.length !== 1 || IG_RESERVED.has(parts[0].toLowerCase())) return null;
    handle = parts[0];
  } else if (host === "facebook.com") {
    network = "Facebook";
    if (!parts.length || FB_RESERVED.has(parts[0].toLowerCase())) return null;
    // /people/Name/123 и /pages/Name/123 — берём числовой id; /CompanyName — сам путь.
    if (parts[0] === "people" || parts[0] === "pages") {
      if (parts.length < 3) return null;
      handle = parts[2];
    } else if (parts.length === 1 || parts[1] === "about") {
      handle = parts[0];
    } else return null;
  } else return null;

  const name = r.title
    .replace(/\s*\(@.*$/, "")                     // "Name (@handle) • Instagram photos…" (и обрезанное "(@han ...")
    .replace(/\s*[•|·–-]\s*(Instagram|Facebook).*$/i, "")
    .replace(/\s*\|\s*[^|]*$/, "")                 // "Name | Kyiv" → "Name"
    .replace(/\s*(\.\.\.|…)\s*$/, "")
    .replace(/[\s(|•·–-]+$/, "")                   // висящие «(» и разделители после обрезки
    .trim() || handle;

  return {
    network,
    handle: handle.toLowerCase(),
    url: `https://${host === "instagram.com" ? "www.instagram.com" : "www.facebook.com"}/${parts.slice(0, parts[0] === "people" || parts[0] === "pages" ? 3 : 1).join("/")}/`,
    name,
    phone: extractPhone(r.snippet),
    snippet: r.snippet,
  };
}
