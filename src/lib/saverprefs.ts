import { scoped } from "./profiles";
import { REC_KEY } from "./recprefs";
import { recChanged } from "./sync";

// Protecao de tela, por perfil: quais titulos ja apareceram (so neste aparelho) e quais a pessoa
// escondeu (Configuracoes > Protecao de tela). Os escondidos vao junto dos gostos das recomendacoes
// (campo "saver" de rtec:rec-prefs), entao sobem para a conta e valem nos outros aparelhos.

export type SaverTitle = { k: string; name: string; kind: "movie" | "series"; image?: string };
export type SeenTitle = SaverTitle & { t: number };

const SEEN_KEY = "rtec:saver-seen";
const MAX_SEEN = 120;

function read<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* armazenamento indisponivel */
  }
}

/** Mesmo titulo em listas diferentes: sem acento, ano entre parenteses, tags [..] e pontuacao. */
export function saverKey(kind: "movie" | "series", name: string) {
  const n = name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\[[^\]]*\]|\((19|20)\d\d\)/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return `${kind}:${n}`;
}

export const loadSeen = (): SeenTitle[] => read<SeenTitle[]>(scoped(SEEN_KEY), []);

/** Guarda que o titulo passou na protecao de tela (mais recente primeiro). */
export function markSeen(t: SaverTitle) {
  const list = loadSeen().filter((s) => s.k !== t.k);
  write(scoped(SEEN_KEY), [{ ...t, t: Date.now() }, ...list].slice(0, MAX_SEEN));
}

export const loadHidden = (): SaverTitle[] => {
  const v = read<{ saver?: SaverTitle[] }>(scoped(REC_KEY), {}).saver;
  return Array.isArray(v) ? v : [];
};

export function setHidden(t: SaverTitle, hide: boolean) {
  const all = read<Record<string, unknown>>(scoped(REC_KEY), {});
  const cur = loadHidden().filter((h) => h.k !== t.k);
  const { k, name, kind, image } = t;
  write(scoped(REC_KEY), { ...all, saver: hide ? [{ k, name, kind, ...(image ? { image } : {}) }, ...cur] : cur });
  recChanged();
}
