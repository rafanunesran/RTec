import { useEffect, useState } from "react";
import { api } from "./api";
import { currentProfile } from "./profiles";

// "Quero assistir": series buscadas fora da lista do cliente (TMDB/TVmaze) que ele quer ver.
// Fica no servidor junto com os alertas de episodios (um por perfil) e chega na mesma resposta de /api/player/alerts.
// Quando a serie aparece na lista do cliente, o sino avisa "Chegou na sua lista".

export type NextEp = { date: string; season: number; episode: number };
export type SeriesCard = { id: string; name: string; logo: string; series_id?: string };
export type Wish = {
  key: string;
  name: string;
  original: string;
  year: number;
  poster: string;
  status: "" | "upcoming" | "running" | "ended";
  premiere: string;
  next: NextEp | null;
  network: string;
  names: string[];
  found: SeriesCard | null;
  t: number;
};
export type Show = Omit<Wish, "names" | "found" | "t"> & { overview: string; in_list: (SeriesCard & { year?: number }) | null };

const CHANGED = "rtec:wishlist";
let wishes: Wish[] = [];
let owner = "";

function own() {
  const p = currentProfile();
  if (owner === p) return;
  owner = p;
  wishes = [];
}
const emit = () => window.dispatchEvent(new Event(CHANGED));
const q = () => `?profile=${encodeURIComponent(currentProfile())}`;

/** Resposta de /api/player/alerts (chamada por epalerts.ts) com o perfil a que ela pertence. */
export function receiveWishes(list: Wish[] | undefined, profile: string) {
  own();
  if (profile !== owner || !Array.isArray(list)) return;
  wishes = list;
  emit();
}
export function resetWishes() {
  owner = currentProfile();
  wishes = [];
  emit();
}

const mine = () => (own(), wishes);
export const wishList = () => mine();
export const arrived = () => mine().filter((w) => w.found);
export const isWished = (key: string) => mine().some((w) => w.key === key);

export function searchShows(term: string) {
  return api.get<{ mode: "xtream" | "m3u"; items: Show[] }>(`/api/player/discover?q=${encodeURIComponent(term)}&profile=${encodeURIComponent(currentProfile())}`);
}

const toWish = (s: Show | Wish): Wish => ({
  key: s.key,
  name: s.name,
  original: s.original,
  year: s.year,
  poster: s.poster,
  status: s.status,
  premiere: s.premiere,
  next: s.next,
  network: s.network,
  names: "names" in s ? s.names : [s.name, s.original].filter(Boolean),
  found: null,
  t: Date.now(),
});

/** Guarda a serie para avisar quando chegar. */
export async function addWish(s: Show) {
  own();
  if (!isWished(s.key)) {
    wishes = [toWish(s), ...wishes];
    emit();
  }
  try {
    const r = await api.put<{ ok: boolean; item: Wish | null }>(`/api/player/wishlist${q()}`, { ...s, on: true });
    if (r.item) {
      wishes = wishes.map((w) => (w.key === s.key ? { ...r.item!, found: w.found } : w));
      emit();
    }
  } catch (e) {
    wishes = wishes.filter((w) => w.key !== s.key);
    emit();
    throw e;
  }
}

export async function removeWish(w: Wish | Show) {
  own();
  const before = wishes;
  wishes = wishes.filter((x) => x.key !== w.key);
  emit();
  try {
    await api.put(`/api/player/wishlist${q()}`, { key: w.key, name: w.name, on: false });
  } catch (e) {
    wishes = before;
    emit();
    throw e;
  }
}

/** Abriu a serie que chegou: sai do "Quero assistir" (o alerta de novos episodios dela continua ligado). */
export function wishSeen(key: string) {
  own();
  wishes = wishes.filter((w) => w.key !== key);
  emit();
  void api.post(`/api/player/wishlist/seen${q()}`, { key }).catch(() => {});
}

/** Lista M3U: o aparelho achou a serie na lista do cliente. */
export async function wishFound(key: string, s: SeriesCard, snap: { count: number; top: number } | null) {
  own();
  wishes = wishes.map((w) => (w.key === key ? { ...w, found: s } : w));
  emit();
  await api.post(`/api/player/wishlist/found${q()}`, { key, id: s.id, name: s.name, logo: s.logo, series_id: s.series_id || "", ...(snap ?? {}) }).catch(() => {});
}

// Mesmo jeito do servidor (wishlist.js) de comparar nomes.
const fold = (t: string) =>
  String(t || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " e ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
const cleanTitle = (name: string) =>
  String(name || "")
    .replace(/^\s*[A-Z]{2,3}\s*[:|-]\s+/, "")
    .replace(/\[[^\]]*\]|\{[^}]*\}/g, " ")
    .replace(/\((19|20)\d{2}\)/g, " ")
    .replace(/\b(19|20)\d{2}\s*$/, " ")
    .replace(/\s+[-|]\s*(dublado|legendado|dual|nacional|4k|fhd|hd|uhd|sd|h265|hevc)\b.*$/i, " ")
    .replace(/\b(dublado|legendado|dual [aá]udio|4k|fhd|uhd|h265|hevc)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Procura a serie na lista do cliente pelo nome (e outros nomes conhecidos). */
export function findInList<T extends { name: string; year?: number }>(w: { name: string; original?: string; names?: string[]; year?: number }, items: T[]): T | null {
  const want = new Set([w.name, w.original || "", ...(w.names || [])].map((n) => fold(cleanTitle(n))).filter((n) => n.length > 1));
  if (!want.size) return null;
  for (const it of items) {
    if (!want.has(fold(cleanTitle(it.name)))) continue;
    const y = it.year || Number(it.name.match(/\((19|20)\d{2}\)/)?.[0]?.slice(1, 5)) || 0;
    if (w.year && y && Math.abs(w.year - y) > 1) continue;
    return it;
  }
  return null;
}

const day = (d: string) => {
  const [y, m, dd] = d.split("-");
  return `${dd}/${m}/${y}`;
};

/** Situacao da serie em uma linha (para o card). */
export function wishLabel(w: Pick<Wish, "status" | "premiere" | "next" | "year"> & { found?: SeriesCard | null }) {
  if (w.found) return "Chegou na sua lista";
  const today = new Date().toISOString().slice(0, 10);
  if (w.premiere && w.premiere > today) return `Estreia em ${day(w.premiere)}`;
  if (w.next?.date) return `${w.next.season && w.next.episode ? `T${w.next.season} E${w.next.episode} ` : "Próximo episódio "}em ${day(w.next.date)}`;
  if (w.status === "upcoming") return "Ainda sem data de estreia";
  if (w.status === "running") return "Em exibição";
  if (w.status === "ended") return "Terminou";
  return w.year ? String(w.year) : "";
}

export function useWishes() {
  const [v, setV] = useState(mine);
  useEffect(() => {
    const on = () => setV(mine());
    window.addEventListener(CHANGED, on);
    on();
    return () => window.removeEventListener(CHANGED, on);
  }, []);
  return v;
}
