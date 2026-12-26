// "Quero assistir": series que o cliente quer ver mas que ainda nao sairam ou nao estao na lista dele.
// A busca e feita fora do fornecedor (TMDB, se TMDB_API_KEY estiver configurada; senao TVmaze, publica).
// Fica guardado no mesmo documento dos alertas de episodios (player_alerts, campo wish, um por perfil).
// Quando a serie aparece na lista do cliente, o sino avisa ("Chegou na sua lista") e o alerta de
// novos episodios dela liga sozinho.

import { cleanTitle } from "./titleinfo.js";

export const MAX_WISH = 60;
const DETAILS_EVERY_MS = 24 * 3600_000; // status e proximo episodio: no maximo 1 vez por dia por serie
const DETAILS_PER_CHECK = 8;
const SEARCH_TTL_MS = 6 * 3600_000;
const TMDB = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p/w342";
const UA = "RTecPlayer/1.0 (series para avisar)";
const tvmaze = () => process.env.RTEC_TVMAZE_URL || "https://api.tvmaze.com";
const cache = new Map();

const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
const isDate = (d) => /^\d{4}-\d{2}-\d{2}/.test(String(d || ""));
export const fold = (t) => String(t || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/&/g, " e ").replace(/[^a-z0-9]+/g, " ").trim();
const plain = (html) => String(html || "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

async function getJson(url, headers = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { Accept: "application/json", "User-Agent": UA, ...headers } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
function tmdbFetch(path, params = {}) {
  const key = process.env.TMDB_API_KEY;
  const q = new URLSearchParams({ language: "pt-BR", ...params });
  if (key.length <= 40) q.set("api_key", key);
  return getJson(`${TMDB}${path}?${q}`, key.length > 40 ? { Authorization: `Bearer ${key}` } : {});
}

// Situacao da serie, do jeito que o aparelho mostra.
// upcoming: ainda nao estreou; running: em exibicao/renovada; ended: terminou ou foi cancelada.
const TMDB_STATUS = { "Returning Series": "running", "In Production": "upcoming", Planned: "upcoming", Pilot: "upcoming", Ended: "ended", Canceled: "ended" };
const TVMAZE_STATUS = { Running: "running", "In Development": "upcoming", "To Be Determined": "running", Ended: "ended" };

function statusOf(raw, table, firstAir, now) {
  if (isDate(firstAir) && Date.parse(firstAir) > now) return "upcoming";
  if (!isDate(firstAir) && raw !== "Ended" && raw !== "Canceled") return "upcoming";
  return table[raw] || "";
}

/** Resultado de /search/tv do TMDB -> serie do jeito que o aparelho recebe. */
export function tmdbShow(r, now = Date.now()) {
  const first = isDate(r.first_air_date) ? r.first_air_date.slice(0, 10) : "";
  return {
    key: `tmdb:${r.id}`,
    name: String(r.name || r.original_name || "").trim(),
    original: String(r.original_name || "").trim(),
    year: Number(first.slice(0, 4)) || 0,
    poster: r.poster_path ? `${IMG}${r.poster_path}` : "",
    overview: String(r.overview || "").trim().slice(0, 400),
    status: first && Date.parse(first) > now ? "upcoming" : first ? "" : "upcoming",
    premiere: first,
    next: null,
    network: "",
  };
}

/** Serie do TVmaze (/search/shows traz { show }) -> serie do jeito que o aparelho recebe. */
export function tvmazeShow(s, now = Date.now()) {
  const first = isDate(s.premiered) ? s.premiered : "";
  return {
    key: `tvmaze:${s.id}`,
    name: String(s.name || "").trim(),
    original: String(s.name || "").trim(),
    year: Number(first.slice(0, 4)) || 0,
    poster: s.image?.medium || s.image?.original || "",
    overview: plain(s.summary).slice(0, 400),
    status: statusOf(s.status, TVMAZE_STATUS, first, now),
    premiere: first,
    next: null,
    network: s.network?.name || s.webChannel?.name || "",
  };
}

/** Busca qualquer serie pelo nome (fora da lista do cliente). Nunca lanca erro: sem resultado devolve []. */
export async function searchShows(q, now = Date.now()) {
  const term = String(q || "").trim().slice(0, 100);
  if (term.length < 2 || process.env.RTEC_NO_ONLINE_INFO === "1") return [];
  const key = fold(term);
  const hit = cache.get(key);
  if (hit && now - hit.at < SEARCH_TTL_MS) return hit.data;
  let out = null;
  if (process.env.TMDB_API_KEY) {
    try {
      const r = await tmdbFetch("/search/tv", { query: term, include_adult: "false" });
      out = (r.results || []).slice(0, 20).map((x) => tmdbShow(x, now));
    } catch {
      out = null;
    }
  }
  if (!out?.length) {
    try {
      const r = await getJson(`${tvmaze()}/search/shows?${new URLSearchParams({ q: term })}`);
      out = (r || []).slice(0, 20).map((x) => tvmazeShow(x.show || {}, now)).filter((s) => s.name);
    } catch {
      out = out || [];
    }
  }
  if (cache.size > 500) cache.clear();
  cache.set(key, { at: now, data: out });
  return out;
}

/**
 * Detalhes de uma serie guardada: situacao, proximo episodio e outros nomes (o nome no Brasil costuma
 * ser o usado pelo fornecedor). Devolve null se nao deu para buscar agora.
 */
export async function showDetails(key, now = Date.now()) {
  if (process.env.RTEC_NO_ONLINE_INFO === "1") return null;
  const [src, id] = String(key).split(":");
  if (!/^\d+$/.test(id || "")) return null;
  try {
    if (src === "tmdb" && process.env.TMDB_API_KEY) {
      const d = await tmdbFetch(`/tv/${id}`, { append_to_response: "alternative_titles" });
      const n = d.next_episode_to_air;
      const alt = (d.alternative_titles?.results || []).filter((a) => ["BR", "PT", "US"].includes(a.iso_3166_1)).map((a) => a.title);
      return {
        status: statusOf(d.status, TMDB_STATUS, d.first_air_date, now),
        premiere: isDate(d.first_air_date) ? d.first_air_date.slice(0, 10) : "",
        next: n && isDate(n.air_date) ? { date: n.air_date.slice(0, 10), season: Number(n.season_number) || 0, episode: Number(n.episode_number) || 0 } : null,
        names: names([d.name, d.original_name, ...alt]),
        network: d.networks?.[0]?.name || "",
      };
    }
    if (src === "tvmaze") {
      const d = await getJson(`${tvmaze()}/shows/${id}?embed[]=nextepisode&embed[]=akas`);
      const n = d._embedded?.nextepisode;
      const akas = (d._embedded?.akas || []).filter((a) => !a.country || ["BR", "PT", "US"].includes(a.country.code)).map((a) => a.name);
      return {
        status: statusOf(d.status, TVMAZE_STATUS, d.premiered, now),
        premiere: isDate(d.premiered) ? d.premiered : "",
        next: n && isDate(n.airdate) ? { date: n.airdate, season: Number(n.season) || 0, episode: Number(n.number) || 0 } : null,
        names: names([d.name, ...akas]),
        network: d.network?.name || d.webChannel?.name || "",
      };
    }
  } catch {
    return null;
  }
  return null;
}

const names = (list) => [...new Set(list.map((n) => String(n || "").trim()).filter(Boolean))].slice(0, 8);

/** Serie que vem do aparelho para guardar. */
export function cleanWish(b) {
  const key = text(b?.key, 40);
  if (!/^(tmdb|tvmaze):\d+$/.test(key)) return null;
  const name = text(b.name, 200).trim();
  if (!name) return null;
  const next = b.next && isDate(b.next.date) ? { date: String(b.next.date).slice(0, 10), season: Number(b.next.season) || 0, episode: Number(b.next.episode) || 0 } : null;
  return {
    key,
    name,
    original: text(b.original, 200).trim(),
    year: Math.max(0, Math.min(2100, Math.round(Number(b.year) || 0))),
    poster: /^https:\/\//.test(text(b.poster, 500)) ? text(b.poster, 500) : "",
    status: ["upcoming", "running", "ended"].includes(b.status) ? b.status : "",
    premiere: isDate(b.premiere) ? String(b.premiere).slice(0, 10) : "",
    next,
    network: text(b.network, 80),
  };
}

/** Liga (guarda) ou desliga (apaga) uma serie da lista "Quero assistir". */
export function setWish(doc, w, on, now = Date.now()) {
  doc.wish = doc.wish || {};
  if (!on) {
    delete doc.wish[w.key];
    return;
  }
  const old = doc.wish[w.key] || {};
  doc.wish[w.key] = { ...old, ...w, names: names([...(old.names || []), w.name, w.original]), t: old.t || now };
  const keys = Object.keys(doc.wish);
  if (keys.length > MAX_WISH) {
    keys.sort((a, b) => (doc.wish[a].t || 0) - (doc.wish[b].t || 0));
    for (const k of keys.slice(0, keys.length - MAX_WISH)) delete doc.wish[k];
  }
}

/** Junta os detalhes buscados agora (situacao, proximo EP, outros nomes). */
export function applyDetails(entry, d, now = Date.now()) {
  if (!d) return entry;
  return { ...entry, status: d.status || entry.status || "", premiere: d.premiere || entry.premiere || "", next: d.next, network: d.network || entry.network || "", names: names([...(entry.names || []), ...d.names]), dt: now };
}

/**
 * Procura a serie guardada entre as series da lista do cliente (nome, nome original ou outro nome;
 * se os dois anos forem conhecidos, no maximo 1 ano de diferenca).
 * items: [{ name, year? }] -> o item achado ou null.
 */
export function findInCatalog(entry, items) {
  const want = new Set(names([entry.name, entry.original, ...(entry.names || [])]).map((n) => fold(cleanTitle(n))).filter((n) => n.length > 1));
  if (!want.size) return null;
  for (const it of items) {
    const n = fold(cleanTitle(it.name));
    if (!want.has(n)) continue;
    const y = Number(it.year) || Number(String(it.name).match(/\((19|20)\d{2}\)/)?.[0]?.slice(1, 5)) || 0;
    if (entry.year && y && Math.abs(entry.year - y) > 1) continue;
    return it;
  }
  return null;
}

/**
 * Confere as series guardadas: atualiza os detalhes (no maximo 1 vez por dia cada) e, com a lista
 * do cliente (catalogItems), marca as que chegaram. Devolve as que chegaram agora.
 */
export async function checkWishes(doc, { catalogItems = null, details = showDetails, now = Date.now() } = {}) {
  const wish = doc.wish || {};
  const arrived = [];
  const stale = Object.values(wish)
    .filter((e) => !e.found && now - (e.dt || 0) > DETAILS_EVERY_MS)
    .slice(0, DETAILS_PER_CHECK);
  await Promise.all(
    stale.map(async (e) => {
      const d = await details(e.key, now).catch(() => null);
      wish[e.key] = d ? applyDetails(e, d, now) : { ...e, dt: now - DETAILS_EVERY_MS + 3600_000 }; // falhou: tenta de novo em 1 h
    }),
  );
  if (catalogItems) {
    for (const e of Object.values(wish)) {
      if (e.found) continue;
      const it = findInCatalog(e, catalogItems);
      if (!it) continue;
      e.found = { id: it.id, name: it.name, logo: it.logo || "", series_id: it.series_id || "", at: now };
      arrived.push(e);
    }
  }
  return arrived;
}

/** O que o aparelho recebe: as series guardadas, as que chegaram primeiro e depois as mais recentes. */
export function wishList(doc) {
  return Object.values(doc.wish || {})
    .map((e) => ({ key: e.key, name: e.name, original: e.original || "", year: e.year || 0, poster: e.poster || "", status: e.status || "", premiere: e.premiere || "", next: e.next || null, network: e.network || "", names: e.names || [], found: e.found || null, t: e.t || 0 }))
    .sort((a, b) => (b.found ? 1 : 0) - (a.found ? 1 : 0) || b.t - a.t);
}
