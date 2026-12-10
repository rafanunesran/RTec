import type { Channel } from "@/lib/api";
import { allProgress, clearProgress, mergeProgress, onProgressSaved, type Progress } from "@/lib/progress";
import { currentProfile, scoped } from "@/lib/profiles";
import { REC_KEY, type RecKind, type RecPrefs } from "@/lib/recprefs";

// Sincroniza favoritos, historico, "Minha fila", progresso e gostos das recomendacoes do perfil com a conta do cliente, para continuar em outro aparelho.
// O aparelho continua guardando tudo no localStorage (abre rapido e funciona sem rede);
// as mudancas sobem ao servidor em lotes e, ao abrir ou voltar para o app, vem o que mudou nos outros aparelhos.

export type ListKey = "favorites" | "history" | "queue";
type Remote = { favorites: Channel[]; favorites_t: number; history: Channel[]; history_t: number; queue?: Channel[]; queue_t?: number; progress: Record<string, Progress>; rec?: Partial<Record<RecKind, RecPrefs>> };

export const LIST_KEYS: Record<ListKey, string> = { favorites: "rtec:favs", history: "rtec:history", queue: "rtec:queue" };
const KEYS = LIST_KEYS;
const META = "rtec:sync"; // { user }: de qual conta sao os dados do perfil guardados neste aparelho
const LIST_DELAY = 1500;
const PROGRESS_DELAY = 30_000; // progresso muda a cada 5 s; sobe no maximo a cada 30 s (economiza gravacoes)
const KEEPALIVE_MAX = 60_000; // limite do navegador para requisicoes que sobrevivem ao fechar a aba

let user = "";
const dirty = { favorites: false, history: false, queue: false, rec: false, progress: new Set<string>() };
let synced = false; // a primeira conversa com a conta ja terminou (deu certo ou nao)
let timer: ReturnType<typeof setTimeout> | undefined;
let dueAt = 0;
let running: Promise<void> | null = null;
let again = false;
const listeners = new Set<(key: ListKey, items: Channel[]) => void>();
const recListeners = new Set<() => void>();
const syncedListeners = new Set<() => void>();

function readJson<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* armazenamento indisponivel */
  }
}

function schedule(ms: number) {
  const at = Date.now() + ms;
  if (timer && dueAt <= at) return;
  clearTimeout(timer);
  dueAt = at;
  timer = setTimeout(() => {
    timer = undefined;
    void syncNow();
  }, ms);
}

const hasDirty = () => dirty.favorites || dirty.history || dirty.queue || dirty.rec || dirty.progress.size > 0;

/** Avisa que uma lista mudou neste aparelho (ja salva no localStorage). */
export function listChanged(key: ListKey) {
  if (!user) return;
  dirty[key] = true;
  schedule(LIST_DELAY);
}

/** Avisa que os gostos das recomendacoes mudaram neste aparelho (ja salvos no localStorage). */
export function recChanged() {
  if (!user) return;
  dirty.rec = true;
  schedule(LIST_DELAY);
}

/** Gostos das recomendacoes que chegaram da conta (outro aparelho). */
export function onRemoteRec(fn: () => void) {
  recListeners.add(fn);
  return () => {
    recListeners.delete(fn);
  };
}

/** Ja conversou com a conta ao abrir (para nao perguntar de novo o que ja foi respondido em outro aparelho). */
export const isSynced = () => synced;
export function onSynced(fn: () => void) {
  syncedListeners.add(fn);
  return () => {
    syncedListeners.delete(fn);
  };
}
function markSynced() {
  if (synced) return;
  synced = true;
  syncedListeners.forEach((l) => l());
}

/** Recebe as listas que chegaram de outro aparelho. */
export function onRemoteList(fn: (key: ListKey, items: Channel[]) => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

onProgressSaved((id) => {
  if (!user) return;
  dirty.progress.add(id);
  schedule(PROGRESS_DELAY);
});

async function send(profile: string, body: unknown, keepalive: boolean): Promise<Remote> {
  const json = JSON.stringify(body);
  const res = await fetch(`/api/player/sync?profile=${encodeURIComponent(profile)}`, {
    method: body ? "PUT" : "GET",
    credentials: "include",
    keepalive: keepalive && json.length < KEEPALIVE_MAX,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? json : undefined,
  });
  if (!res.ok) throw new Error(`sync ${res.status}`);
  return res.json();
}

async function run(keepalive: boolean) {
  const me = user;
  const profile = currentProfile();
  // Chaves do perfil que esta sendo enviado: se trocar de perfil durante o envio, a resposta e descartada.
  const keys = { favorites: scoped(KEYS.favorites, profile), history: scoped(KEYS.history, profile), queue: scoped(KEYS.queue, profile), rec: scoped(REC_KEY, profile), meta: scoped(META, profile) };
  const meta = readJson<{ user: string } | null>(keys.meta, null);
  const first = meta?.user !== me;
  const body: Record<string, unknown> = {};
  const sent = { favorites: dirty.favorites, history: dirty.history, queue: dirty.queue, rec: dirty.rec, progress: [...dirty.progress] };

  if (first && !meta) {
    // Aparelho que ja usava o app antes da sincronizacao: junta o que estava guardado nele com a conta.
    body.merge = true;
    body.favorites = readJson(keys.favorites, []);
    body.history = readJson(keys.history, []);
    body.queue = readJson(keys.queue, []);
    body.progress = allProgress();
    body.rec = readJson(keys.rec, {});
  } else if (first) {
    // Outra conta usou este aparelho: comeca so com o que esta na conta atual.
    clearProgress();
  } else {
    for (const key of ["favorites", "history", "queue"] as const) if (sent[key]) body[key] = readJson(keys[key], []);
    if (sent.rec) body.rec = readJson(keys.rec, {});
    const all = allProgress();
    const progress = Object.fromEntries(sent.progress.filter((id) => all[id]).map((id) => [id, all[id]]));
    if (sent.progress.length) body.progress = progress;
  }
  dirty.favorites = dirty.history = dirty.queue = dirty.rec = false;
  dirty.progress.clear();

  let remote: Remote;
  try {
    remote = await send(profile, Object.keys(body).length ? body : null, keepalive);
  } catch {
    // Sem rede: tenta de novo depois, sem perder o que mudou.
    if (sent.favorites) dirty.favorites = true;
    if (sent.history) dirty.history = true;
    if (sent.queue) dirty.queue = true;
    if (sent.rec) dirty.rec = true;
    sent.progress.forEach((id) => dirty.progress.add(id));
    if (!first && hasDirty()) schedule(60_000);
    markSynced(); // sem rede vale o que esta no aparelho
    return;
  }
  if (profile !== currentProfile()) return;

  for (const key of ["favorites", "history", "queue"] as const) {
    if (dirty[key]) continue; // mudou de novo enquanto enviava: vale a versao deste aparelho
    const items = remote[key] ?? [];
    if (JSON.stringify(items) === JSON.stringify(readJson(keys[key], []))) continue;
    writeJson(keys[key], items);
    listeners.forEach((l) => l(key, items));
  }
  // Gostos das recomendacoes: o que esta na conta vale (outro aparelho pode ter respondido antes).
  if (!dirty.rec && remote.rec) {
    const local = readJson<Partial<Record<RecKind, RecPrefs>>>(keys.rec, {});
    const next = { ...(first ? {} : local), ...remote.rec };
    if (JSON.stringify(next) !== JSON.stringify(local)) {
      writeJson(keys.rec, next);
      recListeners.forEach((l) => l());
    }
  }
  mergeProgress(remote.progress ?? {});
  writeJson(keys.meta, { user: me });
  markSynced();
}

/** Envia o que mudou e busca o que veio de outros aparelhos. */
export function syncNow(keepalive = false): Promise<void> {
  if (!user) return Promise.resolve();
  if (running) {
    again = true;
    return running;
  }
  clearTimeout(timer);
  timer = undefined;
  running = run(keepalive).finally(() => {
    running = null;
    if (again) {
      again = false;
      void syncNow();
    }
  });
  return running;
}

/** Liga a sincronizacao para a conta logada (perfil escolhido em profiles.ts). Devolve a funcao que desliga. */
export function startSync(username: string) {
  user = username;
  synced = false;
  void syncNow();
  const onVisibility = () => {
    if (document.visibilityState === "visible") void syncNow();
    else if (hasDirty()) void syncNow(true);
  };
  const onHide = () => hasDirty() && void syncNow(true);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onHide);
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", onHide);
    if (hasDirty()) void syncNow(true);
    clearTimeout(timer);
    timer = undefined;
    user = "";
  };
}
