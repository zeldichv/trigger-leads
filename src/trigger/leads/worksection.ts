// Worksection admin API v2.
// Подпись: hash = md5(<query string без hash> + API key). Работает только GET —
// POST с той же подписью API отклоняет (проверено).
import { createHash } from "node:crypto";

export type WsConfig = {
  accountUrl: string; // https://xxx.worksection.com
  apiKey: string;
  projectId: string;
  assigneeEmail?: string;
};

export type WsTask = { id: number | string; name: string; text?: string };

async function call<T>(cfg: WsConfig, params: Record<string, string>): Promise<T> {
  const query = new URLSearchParams(params).toString();
  const hash = createHash("md5").update(query + cfg.apiKey).digest("hex");
  const url = `${cfg.accountUrl.replace(/\/+$/, "")}/api/admin/v2/?${query}&hash=${hash}`;

  const res = await fetch(url);
  const body = await res.text();
  let json: { status?: string; message?: string; data?: T };
  try {
    json = JSON.parse(body);
  } catch {
    throw new Error(`Worksection ${params.action}: HTTP ${res.status}, not JSON: ${body.slice(0, 200)}`);
  }
  if (json.status !== "ok") {
    throw new Error(`Worksection ${params.action}: ${json.message ?? body.slice(0, 200)}`);
  }
  return json.data as T;
}

/** Все задачи проекта (с текстом) — для проверки дублей. */
export function getProjectTasks(cfg: WsConfig): Promise<WsTask[]> {
  return call<WsTask[]>(cfg, {
    action: "get_tasks",
    id_project: cfg.projectId,
    extra: "text",
  }).then((d) => d ?? []);
}

/** Создаёт задачу в проекте. */
export function createTask(cfg: WsConfig, title: string, text: string): Promise<WsTask> {
  const params: Record<string, string> = {
    action: "post_task",
    id_project: cfg.projectId,
    title,
    text,
  };
  if (cfg.assigneeEmail) params.email_user_to = cfg.assigneeEmail;
  return call<WsTask>(cfg, params);
}
