// "Pular intro" e "Proximo EP" nos creditos, sem configurar titulo por titulo.
// - Principal: o servidor de video (STREAM_PROXY_URL, Oracle) compara o audio do episodio com o do vizinho
//   e acha a abertura e os creditos de cada um (public/proxy/server.mjs). Demora um pouco na primeira vez;
//   o resultado fica no banco (colecao episode_marks) e vale para todos os clientes com o mesmo episodio.
// - Reforco: TheIntroDB (base publica, pelo codigo TMDB), usada enquanto o audio nao ficou pronto ou quando
//   ele nao achou nada.
import crypto from "node:crypto";

const TIDB = "https://api.theintrodb.org/v4/media";
const POST_MIN = 20; // mesma regra do servidor de video: sobra maior que isso depois dos creditos = cena pos-creditos
export const RETRY_FAILED_MS = 6 * 3600 * 1000;
// Versao da analise guardada no banco (2: abertura ate 12 min / metade do EP; 3: abertura curta, a partir de 8 s).
// Vem do servidor de video (v na resposta), entao so vale quando ele ja esta atualizado.
export const MARKS_V = 3;

const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");
const round = (n) => Math.round(n * 10) / 10;

/**
 * Chave do episodio no banco. Links Xtream (".../series/usuario/senha/123.mp4") ficam so com servidor + arquivo,
 * entao outras linhas do mesmo fornecedor aproveitam a analise; outros links usam o caminho inteiro.
 */
export function markKey(url) {
  try {
    const u = new URL(url);
    const file = u.pathname.split("/").pop() || "";
    const id = /^\d+\.\w{2,5}$/.test(file) ? file : `${u.pathname}${u.search}`;
    return sha1(`${u.host.toLowerCase()}|${id}`).slice(0, 24);
  } catch {
    return "";
  }
}

/** Vizinhos para comparar: o proximo da mesma temporada primeiro, depois o anterior. */
export function neighbors(episodes, i) {
  const ep = episodes[i];
  const same = (e) => e && e.url && e.season === ep.season;
  return [episodes[i + 1], episodes[i - 1]].filter(same).concat([episodes[i + 1], episodes[i - 1]].filter((e) => e?.url && !same(e))).slice(0, 2);
}

/** Marcas no formato que vai para o reprodutor. */
export function cleanMarks(m) {
  if (!m) return null;
  const intro = Array.isArray(m.intro) && m.intro[1] > m.intro[0] ? [round(m.intro[0]), round(m.intro[1])] : null;
  const credits = Number(m.credits) > 0 ? round(m.credits) : null;
  if (!intro && credits == null) return null;
  return { intro, credits, post: credits != null && !!m.post };
}

/** Resposta da TheIntroDB (v4) para o mesmo formato. dur em segundos (0 se nao souber). */
export function fromTheIntroDb(data, dur = 0) {
  const intro = (data?.intro || []).find((s) => s && s.end_ms != null);
  const cr = (data?.credits || []).find((s) => s && s.start_ms != null);
  let post = false;
  if (cr && cr.end_ms != null) post = dur ? dur - cr.end_ms / 1000 > POST_MIN : true;
  return cleanMarks({
    intro: intro ? [(intro.start_ms || 0) / 1000, intro.end_ms / 1000] : null,
    credits: cr ? cr.start_ms / 1000 : null,
    post,
  });
}

const tidbCache = new Map();

/** Consulta a TheIntroDB. Nunca lanca erro: sem resultado devolve null. */
export async function theIntroDb(tmdbId, season, episode, dur = 0) {
  if (!/^\d+$/.test(String(tmdbId || "")) || process.env.RTEC_NO_ONLINE_INFO === "1") return null;
  const key = `${tmdbId}|${season}|${episode}`;
  const hit = tidbCache.get(key);
  if (hit && Date.now() - hit.at < 6 * 3600 * 1000) return hit.data;
  let data = null;
  try {
    const q = new URLSearchParams({ tmdb_id: String(tmdbId), season: String(season), episode: String(episode) });
    if (dur > 0) q.set("duration_ms", String(Math.round(dur * 1000)));
    const res = await fetch(`${TIDB}?${q}`, { signal: AbortSignal.timeout(5000), headers: { Accept: "application/json" } });
    if (res.ok) data = fromTheIntroDb(await res.json(), dur);
  } catch {
    data = null;
  }
  if (tidbCache.size > 5000) tidbCache.clear();
  tidbCache.set(key, { at: Date.now(), data });
  return data;
}

// ---------- Numeracao do fornecedor x numeracao do TMDB (usada pela TheIntroDB) ----------
// Animes longos (One Piece, Naruto...) costumam vir do fornecedor como "Temporada 1, EP 500" ou com o numero
// corrido dentro de cada temporada (T2 EP 62), enquanto o TMDB divide em temporadas que recomecam no EP 1.
// Quando a busca direta na TheIntroDB nao acha nada, o numero corrido do episodio e convertido para a
// temporada/EP do TMDB pela quantidade de episodios de cada temporada.

/** Numero corrido do episodio (1, 2, 3... desde o primeiro EP da serie, sem especiais/temporada 0). */
export function absoluteNumber(episodes, ep) {
  if (!ep || !(ep.season > 0) || !(ep.episode > 0)) return 0;
  const bySeason = new Map();
  for (const e of episodes || []) {
    if (!(e.season > 0) || !(e.episode > 0)) continue;
    const s = bySeason.get(e.season) || { min: Infinity, max: 0 };
    s.min = Math.min(s.min, e.episode);
    s.max = Math.max(s.max, e.episode);
    bySeason.set(e.season, s);
  }
  const mine = bySeason.get(ep.season);
  // Temporada que nao comeca no EP 1 (T2 EP 62): o fornecedor ja usa o numero corrido.
  if (mine && mine.min > 1 && ep.season > 1) return ep.episode;
  let before = 0;
  for (const [s, v] of bySeason) if (s < ep.season) before += v.max;
  return before + ep.episode;
}

/** Numero corrido -> { season, episode } do TMDB. counts: [{ season, count }] (temporadas > 0). */
export function toTmdbNumber(counts, abs) {
  let left = abs;
  for (const c of [...(counts || [])].filter((x) => x.season > 0 && x.count > 0).sort((a, b) => a.season - b.season)) {
    if (left <= c.count) return { season: c.season, episode: left };
    left -= c.count;
  }
  return null;
}

const countsCache = new Map();

/** Quantos episodios tem cada temporada da serie no TMDB (precisa de TMDB_API_KEY). Nunca lanca erro. */
export async function tmdbSeasonCounts(tmdbId) {
  const key = process.env.TMDB_API_KEY;
  if (!key || !/^\d+$/.test(String(tmdbId || "")) || process.env.RTEC_NO_ONLINE_INFO === "1") return null;
  const hit = countsCache.get(String(tmdbId));
  if (hit && Date.now() - hit.at < 24 * 3600 * 1000) return hit.data;
  let data = null;
  try {
    const q = new URLSearchParams();
    if (key.length <= 40) q.set("api_key", key);
    const res = await fetch(`https://api.themoviedb.org/3/tv/${tmdbId}?${q}`, {
      signal: AbortSignal.timeout(5000),
      headers: { Accept: "application/json", ...(key.length > 40 ? { Authorization: `Bearer ${key}` } : {}) },
    });
    if (res.ok) {
      const d = await res.json();
      data = (d.seasons || []).map((s) => ({ season: Number(s.season_number) || 0, count: Number(s.episode_count) || 0 })).filter((s) => s.season > 0 && s.count > 0);
      if (!data.length) data = null;
    }
  } catch {
    data = null;
  }
  if (countsCache.size > 2000) countsCache.clear();
  countsCache.set(String(tmdbId), { at: Date.now(), data });
  return data;
}

/**
 * Marcas da TheIntroDB para um episodio do fornecedor: primeiro com a temporada/EP do fornecedor; sem
 * resultado, com o numero convertido para o do TMDB (e, por garantia, o numero corrido na temporada do TMDB).
 */
export async function publicEpisodeMarks(tmdbId, episodes, ep, dur = 0, { lookup = theIntroDb, counts = tmdbSeasonCounts } = {}) {
  const direct = await lookup(tmdbId, ep.season, ep.episode, dur);
  if (direct) return direct;
  const abs = absoluteNumber(episodes, ep);
  if (!abs) return null;
  const tried = new Set([`${ep.season}|${ep.episode}`]);
  const tries = [];
  const c = await counts(tmdbId);
  const mapped = c ? toTmdbNumber(c, abs) : null;
  if (mapped) {
    tries.push([mapped.season, mapped.episode]);
    tries.push([mapped.season, abs]); // temporadas do TMDB com numero corrido
  }
  tries.push([1, abs]);
  const todo = tries.filter(([s, e]) => !tried.has(`${s}|${e}`) && tried.add(`${s}|${e}`));
  // Em paralelo (cada consulta tem ate 5 s); vale a primeira da lista que achou algo.
  const found = await Promise.all(todo.map(([s, e]) => lookup(tmdbId, s, e, dur).catch(() => null)));
  return found.find(Boolean) || null;
}
