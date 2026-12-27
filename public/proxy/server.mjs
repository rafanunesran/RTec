// RTec - servidor de video (proxy) para rodar numa VPS, ex: Oracle Cloud "Always Free".
// Repassa os streams do fornecedor para o reprodutor web, sem o limite de banda/tempo da Vercel.
// Aceita so links assinados pelo painel (mesmo PROXY_SECRET configurado na Vercel), com validade.
// Uso: PROXY_SECRET=... PORT=8080 node server.mjs   (sem dependencias; Node 18+)
import http from "node:http";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SECRET = process.env.PROXY_SECRET;
const PORT = Number(process.env.PORT || 8080);
// So o Caddy (https, na mesma maquina) fala com este servidor: a porta em http nao fica aberta para a internet.
const HOST = process.env.HOST || "127.0.0.1";
const UA = "VLC/3.0.20 LibVLC/3.0.20";
const refusals = []; // ultimas recusas do fornecedor (Admin > Configuracoes > servidor de video)
const TTL_SECONDS = 12 * 3600;
// Canais com audio Dolby (AC-3) ficam mudos no navegador: /api/player/aac troca so o audio por AAC com o
// ffmpeg (a imagem passa sem mexer, gasta pouco processador). Limite de conversoes ao mesmo tempo.
const MAX_AAC = Number(process.env.MAX_AAC || 8);
let aacRunning = 0;
let streaming = 0;
const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (!SECRET && isMain) {
  console.error("Defina PROXY_SECRET (o mesmo valor configurado na Vercel).");
  process.exit(1);
}

const sign = (c, e, u) => crypto.createHmac("sha256", SECRET).update(`${c}|${e}|${u}`).digest("base64url").slice(0, 32);

function valid(c, e, u, s) {
  if (!c || !(Number(e) > Date.now() / 1000)) return false;
  const a = Buffer.from(sign(c, e, u));
  const b = Buffer.from(String(s || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// O link do fornecedor viaja cifrado (AES-256-GCM, mesmo formato de server/seal.js no painel).
const URL_KEY = crypto.createHash("sha256").update(`rtec-url-v1|${SECRET}`).digest();

function seal(url) {
  const iv = crypto.createHmac("sha256", URL_KEY).update(url).digest().subarray(0, 12);
  const c = crypto.createCipheriv("aes-256-gcm", URL_KEY, iv);
  const ct = Buffer.concat([c.update(url, "utf8"), c.final()]);
  return `x${Buffer.concat([iv, ct, c.getAuthTag()]).toString("base64url")}`;
}

function open(token) {
  if (/^https?:\/\//i.test(token)) return token; // link antigo, sem cifra
  if (!/^x[\w-]{40,}$/.test(token)) return "";
  try {
    const raw = Buffer.from(token.slice(1), "base64url");
    const d = crypto.createDecipheriv("aes-256-gcm", URL_KEY, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString("utf8");
  } catch {
    return "";
  }
}

function link(c, url) {
  const e = Math.ceil((Date.now() / 1000 + TTL_SECONDS) / 3600) * 3600;
  const u = seal(url);
  return `/api/player/proxy?${new URLSearchParams({ u, c, e: String(e), s: sign(c, e, u) })}`;
}

/** Reescreve playlists HLS para que segmentos e chaves tambem passem por aqui. */
function rewriteHls(text, baseUrl, c) {
  const abs = (u) => new URL(u, baseUrl).toString();
  return text
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith("#")) return line.replace(/URI="([^"]+)"/g, (_m, u) => `URI="${link(c, abs(u))}"`);
      return link(c, abs(t));
    })
    .join("\n");
}

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" });
  res.end(body);
}

/** Repassa o canal com o audio convertido para AAC (MPEG-TS continuo, para o mpegts.js). */
function aac(u, req, res) {
  if (aacRunning >= MAX_AAC) return send(res, 503, "Muitas conversoes de audio ao mesmo tempo");
  // Link HLS o ffmpeg ja acompanha sozinho; MPEG-TS continuo precisa reconectar se o fornecedor cortar.
  const input = /\.m3u8$/i.test(new URL(u).pathname) ? [] : ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5"];
  const ff = spawn(
    "ffmpeg",
    [
      "-loglevel", "error", "-nostdin",
      "-user_agent", UA,
      "-protocol_whitelist", "http,https,tcp,tls,crypto",
      ...input,
      "-probesize", "2000000", "-analyzeduration", "2000000", // comeca a tocar mais rapido
      "-i", u,
      "-map", "0:v:0?", "-map", "0:a:0",
      "-c:v", "copy", "-c:a", "aac", "-ac", "2", "-b:a", "160k",
      "-f", "mpegts", "-muxdelay", "0", "pipe:1",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  aacRunning++;
  let done = false;
  const stop = () => {
    if (done) return;
    done = true;
    aacRunning--;
    ff.kill("SIGKILL");
  };
  ff.on("error", (err) => {
    console.warn(`[aac] ffmpeg nao abriu: ${err.message}`);
    stop();
    if (!res.headersSent) send(res, 500, "ffmpeg nao instalado");
    else res.end();
  });
  ff.stderr.on("data", (d) => console.warn(`[aac] ${new URL(u).host}: ${String(d).trim().slice(0, 300)}`));
  ff.stdout.once("data", () => res.headersSent || res.writeHead(200, { "Content-Type": "video/mp2t", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" }));
  ff.stdout.pipe(res);
  ff.on("close", () => {
    stop();
    if (!res.headersSent) send(res, 502, "Nao consegui abrir o canal para converter o audio");
    else res.end();
  });
  req.on("close", stop);
  res.on("close", stop);
}

// ---------- Legendas de dentro do arquivo (MKV/MP4) ----------
// O navegador nao mostra a legenda que vem dentro do arquivo do filme/episodio (faixa embutida no MKV/MP4).
// /api/player/subs?list=1 diz quais legendas de texto o arquivo tem (ffprobe le so o cabecalho) e
// /api/player/subs?i=N&t=S tira a legenda N em WebVTT a partir do segundo S, aos poucos, com o ffmpeg (copia
// so o texto; o video nao e convertido). Usa a mesma assinatura do link do proxy.
const MAX_SUBS = Number(process.env.MAX_SUBS || 6);
let subsRunning = 0;
const TEXT_SUBS = /^(subrip|srt|ass|ssa|mov_text|webvtt|text|microdvd|subviewer1?|sami|realtext|jacosub|mpl2|pjs|vplayer|stl)$/;
const subsCache = new Map(); // link -> { at, data }

async function subsList(u, res) {
  const hit = subsCache.get(u);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return json(res, 200, hit.data);
  let out;
  try {
    out = await run("ffprobe", ["-v", "error", ...netArgs, "-rw_timeout", "15000000", "-show_entries", "stream=codec_type,codec_name:stream_tags=language,title", "-of", "json", u], { timeoutMs: 25_000 });
  } catch (err) {
    return json(res, 502, { error: String(err.message || err).slice(0, 200) });
  }
  let streams = [];
  try {
    streams = JSON.parse(out).streams || [];
  } catch {
    /* resposta vazia */
  }
  const subs = [];
  let n = 0; // posicao entre as legendas (0:s:N), contando tambem as de imagem
  for (const st of streams) {
    if (st.codec_type !== "subtitle") continue;
    if (TEXT_SUBS.test(st.codec_name || "")) subs.push({ i: n, lang: st.tags?.language || "", title: st.tags?.title || "", codec: st.codec_name });
    n++;
  }
  const audio = streams.filter((st) => st.codec_type === "audio").map((st) => st.tags?.language || "");
  const data = { subs, image_subs: n - subs.length, audio };
  subsCache.set(u, { at: Date.now(), data });
  if (subsCache.size > 500) subsCache.delete(subsCache.keys().next().value);
  json(res, 200, data);
}

function subsTrack(u, i, t, req, res) {
  if (subsRunning >= MAX_SUBS) return send(res, 503, "Muitas legendas sendo lidas ao mesmo tempo");
  const ff = spawn(
    "ffmpeg",
    [
      "-loglevel", "error", "-nostdin",
      ...netArgs,
      "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5",
      ...(t > 1 ? ["-ss", String(t)] : []),
      "-i", u,
      "-copyts", // mantem o tempo do filme (comecando no meio, a legenda continua no ponto certo)
      "-map", `0:s:${i}`,
      "-c:s", "webvtt", "-f", "webvtt", "-flush_packets", "1", "pipe:1",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  subsRunning++;
  let done = false;
  const timer = setTimeout(() => stop(), 4 * 3600_000);
  const stop = () => {
    if (done) return;
    done = true;
    subsRunning--;
    clearTimeout(timer);
    ff.kill("SIGKILL");
  };
  let err = "";
  ff.on("error", () => {
    stop();
    if (!res.headersSent) send(res, 500, "ffmpeg nao instalado");
    else res.end();
  });
  ff.stderr.on("data", (d) => (err = (err + d).slice(-300)));
  res.writeHead(200, { "Content-Type": "text/vtt; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
  ff.stdout.pipe(res);
  ff.on("close", (code) => {
    if (code && err) console.warn(`[subs] ${new URL(u).host}: ${err.trim().slice(0, 200)}`);
    stop();
    res.end();
  });
  req.on("close", stop);
  res.on("close", stop);
}

// ---------- Economizar dados: filme/episodio convertido para 720p na hora ----------
// O fornecedor manda um formato so (as vezes 1080p/4K com 3 GB por episodio). Com "Economizar dados" ligado no
// player, /api/player/lite entrega o mesmo arquivo convertido pelo ffmpeg para no maximo 720p (H.264 + AAC, ~1,8
// Mbit/s, menos de 1 GB por hora) em HLS: uma lista com todos os pedacos de 6 s (o player sabe a duracao e a
// barra de tempo funciona) e cada pedaco convertido sob demanda. Um ffmpeg por sessao converte em sequencia, para
// quando estiver ~50 s a frente do que o aparelho pediu e recomeca do ponto certo quando a pessoa pula para longe.
// Converter video pesa no processador: no maximo MAX_LITE sessoes ao mesmo tempo (as outras tocam o original).
const MAX_LITE = Number(process.env.MAX_LITE || 3);
const LITE_SEG = 6; // segundos por pedaco
const LITE_AHEAD = 8; // pedacos prontos a frente do ultimo pedido (depois disso o ffmpeg pausa)
const LITE_IDLE_MS = 90_000; // sessao sem pedidos ha 1,5 min e encerrada
const LITE_DIR = path.join(os.tmpdir(), "rtec-lite");
const liteSessions = new Map(); // chave -> sessao
const durCache = new Map(); // link -> { at, dur }

export function liteArgs(u, n, dir) {
  return [
    "-loglevel", "error", "-nostdin",
    ...netArgs,
    "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5",
    ...(n > 0 ? ["-ss", String(n * LITE_SEG)] : []),
    "-i", u,
    "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn",
    // No maximo 720p (video menor fica do tamanho que esta); 10 bits/HEVC vira H.264 comum, que tudo toca.
    "-vf", "scale=-2:'min(720,ih)':flags=bicubic,format=yuv420p",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-maxrate", "1800k", "-bufsize", "3600k",
    "-profile:v", "high", "-level", "4.0",
    // Quadro-chave so a cada 6 s certinho: cada pedaco comeca exatamente no tempo que a lista diz.
    "-g", "1000", "-sc_threshold", "0", "-force_key_frames", `expr:gte(t,n_forced*${LITE_SEG})`,
    "-c:a", "aac", "-ac", "2", "-b:a", "128k",
    // Tempo do filme mantido: comecando no meio, o pedaco N continua no segundo N x 6.
    ...(n > 0 ? ["-output_ts_offset", String(n * LITE_SEG)] : []),
    "-f", "hls", "-hls_time", String(LITE_SEG - 0.1), "-hls_list_size", "0", "-hls_flags", "temp_file",
    "-start_number", String(n), "-hls_segment_filename", path.join(dir, "seg_%d.ts"), path.join(dir, "ff.m3u8"),
  ];
}

const segFile = (sess, n) => path.join(sess.dir, `seg_${n}.ts`);

function liteStop(sess) {
  if (!sess.ff) return;
  const ff = sess.ff;
  sess.ff = null;
  try {
    ff.kill("SIGCONT");
    ff.kill("SIGKILL");
  } catch {
    /* ja saiu */
  }
}

function liteClose(key) {
  const sess = liteSessions.get(key);
  if (!sess) return;
  liteSessions.delete(key);
  liteStop(sess);
  clearInterval(sess.timer);
  fs.rm(sess.dir, { recursive: true, force: true }, () => {});
}

/** (Re)comeca a conversao no pedaco n. */
function liteStart(sess, n) {
  liteStop(sess);
  sess.start = n;
  sess.paused = false;
  sess.error = "";
  sess.ended = false;
  let err = "";
  const ff = spawn("ffmpeg", liteArgs(sess.u, n, sess.dir), { stdio: ["ignore", "ignore", "pipe"] });
  sess.ff = ff;
  ff.stderr.on("data", (d) => (err = (err + d).slice(-300)));
  ff.on("error", () => {
    if (sess.ff === ff) sess.error = "ffmpeg nao instalado";
  });
  ff.on("close", (code) => {
    if (sess.ff !== ff) return; // foi trocado por outro (pulo na barra de tempo)
    sess.ff = null;
    if (code) {
      sess.error = err.trim().slice(0, 200) || `ffmpeg saiu com ${code}`;
      console.warn(`[lite] ${new URL(sess.u).host}: ${sess.error}`);
    } else sess.ended = true;
  });
}

/** A cada segundo: pausa o ffmpeg quando esta muito a frente, continua quando o aparelho alcanca, limpa o velho. */
function liteTick(key) {
  const sess = liteSessions.get(key);
  if (!sess) return;
  if (Date.now() - sess.at > LITE_IDLE_MS) return liteClose(key);
  if (sess.ff) {
    const ahead = liteFrontier(sess) > sess.last + LITE_AHEAD;
    if (ahead !== sess.paused) {
      try {
        sess.ff.kill(ahead ? "SIGSTOP" : "SIGCONT");
        sess.paused = ahead;
      } catch {
        /* ja saiu */
      }
    }
  }
  fs.readdir(sess.dir, (e, files) => {
    if (e) return;
    for (const f of files) {
      const m = /^seg_(\d+)\.ts$/.exec(f);
      if (m && (Number(m[1]) < sess.last - 3 || Number(m[1]) > sess.last + 40)) fs.rm(path.join(sess.dir, f), { force: true }, () => {});
    }
  });
}

async function liteDuration(u) {
  const hit = durCache.get(u);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.dur;
  const out = await run("ffprobe", ["-v", "error", ...netArgs, "-rw_timeout", "15000000", "-show_entries", "format=duration", "-of", "csv=p=0", u], { timeoutMs: 25_000 });
  const dur = Number(String(out).trim()) || 0;
  if (dur > 0) {
    durCache.set(u, { at: Date.now(), dur });
    if (durCache.size > 500) durCache.delete(durCache.keys().next().value);
  }
  return dur;
}

/** Lista HLS com todos os pedacos (tipo VOD): o player sabe a duracao e pode pular para qualquer ponto. */
export function litePlaylist(dur, query) {
  const count = Math.ceil(dur / LITE_SEG - 0.01);
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3", `#EXT-X-TARGETDURATION:${LITE_SEG}`, "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:VOD"];
  for (let n = 0; n < count; n++) {
    const len = Math.min(LITE_SEG, dur - n * LITE_SEG);
    lines.push(`#EXTINF:${len.toFixed(3)},`, `/api/player/lite?${query}&n=${n}`);
  }
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

const liteKey = (u, c) => crypto.createHash("sha1").update(`${c}|${u}`).digest("hex").slice(0, 20);

/** /api/player/lite?u&c&e&s: a lista (com &t=segundo para ja comecar a converter dali); &n=N: o pedaco N. */
async function lite(u, url, req, res) {
  const c = url.searchParams.get("c") || "";
  const key = liteKey(u, c);
  let sess = liteSessions.get(key);
  const nParam = url.searchParams.get("n");

  if (nParam === null) {
    if (!sess) {
      // A mesma conta abriu outro video: a sessao antiga (parada ha 15 s) sai e libera a vaga.
      for (const [k, s] of liteSessions) if (s.c === c && Date.now() - s.at > 15_000) liteClose(k);
      if (liteSessions.size >= MAX_LITE) return send(res, 503, "Servidor ocupado convertendo outros videos");
    }
    let dur;
    try {
      dur = sess?.dur || (await liteDuration(u));
    } catch (err) {
      return send(res, 502, `Nao consegui abrir o video: ${String(err.message || err).slice(0, 150)}`);
    }
    if (!(dur > 0)) return send(res, 422, "Video sem duracao (ao vivo?): nao da para converter");
    sess = liteSessions.get(key);
    if (!sess) {
      if (liteSessions.size >= MAX_LITE) return send(res, 503, "Servidor ocupado convertendo outros videos");
      const dir = path.join(LITE_DIR, key);
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      sess = { u, c, dir, dur, at: Date.now(), last: 0, start: 0, ff: null, paused: false, error: "", ended: false };
      sess.timer = setInterval(() => liteTick(key), 1000);
      sess.timer.unref?.();
      liteSessions.set(key, sess);
    }
    sess.at = Date.now();
    // Ja comeca a converter de onde a pessoa parou: o primeiro pedaco fica pronto mais rapido.
    const t = Math.max(0, Math.min(dur - 1, Number(url.searchParams.get("t")) || 0));
    const first = Math.floor(t / LITE_SEG);
    if (!sess.ff && !fs.existsSync(segFile(sess, first))) {
      sess.last = first;
      liteStart(sess, first);
    }
    const q = new URLSearchParams();
    for (const k of ["u", "c", "e", "s"]) q.set(k, url.searchParams.get(k) || "");
    res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
    return res.end(litePlaylist(dur, q.toString()));
  }

  const n = Number(nParam);
  if (!sess) return send(res, 410, "Sessao encerrada: abra o video de novo");
  if (!Number.isInteger(n) || n < 0 || n * LITE_SEG >= sess.dur) return send(res, 400, "Pedaco invalido");
  sess.at = Date.now();
  const file = segFile(sess, n);
  if (!fs.existsSync(file)) {
    // Fora do trecho que o ffmpeg esta convertendo (pulo na barra de tempo): recomeca dali.
    const near = sess.ff && n >= sess.start && n <= liteFrontier(sess) + 2;
    sess.last = n;
    if (!near) liteStart(sess, n);
    else if (sess.paused) {
      sess.ff.kill("SIGCONT");
      sess.paused = false;
    }
  }
  sess.last = n;
  let gone = false;
  req.on("close", () => (gone = true));
  const until = Date.now() + 60_000;
  while (!fs.existsSync(file)) {
    if (gone) return;
    if (!sess.ff && (sess.error || sess.ended)) return send(res, 502, sess.error || "Conversao terminou antes deste pedaco");
    if (Date.now() > until) return send(res, 504, "A conversao esta demorando demais");
    await new Promise((r) => setTimeout(r, 150));
    sess.at = Date.now();
  }
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, "Pedaco nao encontrado");
    res.writeHead(200, { "Content-Type": "video/mp2t", "Content-Length": buf.length, "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
    res.end(buf);
  });
}

/** Proximo pedaco que o ffmpeg ainda vai entregar (o primeiro que falta desde onde ele comecou). */
function liteFrontier(sess) {
  let k = Math.max(sess.start, sess.last - 3);
  while (fs.existsSync(segFile(sess, k))) k++;
  return k;
}

// ---------- Pular intro / Proximo EP: abertura e creditos achados pelo audio ----------
// A abertura (e a musica dos creditos) se repete em todos os episodios de uma temporada. O ffmpeg tira a
// "impressao digital" do audio (chromaprint) do comeco e do fim de dois episodios e aqui se procura o trecho
// que toca igual nos dois. Cada episodio fica com a posicao e o tamanho dele (nada fixo por serie).
// Roda um episodio por vez (uma conexao a mais no fornecedor) e o painel guarda o resultado no banco.
const FP_STEP = 0.1238; // segundos por ponto do chromaprint
const FP_BITS = 6; // dois pontos "tocam igual" com ate 6 bits diferentes (de 32)
const FP_GAP = 3.5; // buraco tolerado dentro do mesmo trecho (s)
// Comedias tem abertura curta (Brooklyn Nine-Nine ~10-15 s, Modern Family ~10 s): 8 s ja vale.
const INTRO_MIN = 8;
// Versao da analise: o painel refaz episodios guardados sem abertura por versoes antigas.
export const ANALYSIS_V = 3;
const INTRO_MAX = 180;
const CREDITS_MIN = 15;
// Sobra depois dos creditos maior que isso: cena pos-creditos (o botao Proximo EP nao aparece nos creditos).
const POST_MIN = 20;
// Abertura: ate 12 min do comeco (no maximo metade do episodio). A cena antes dela muda de tamanho de um
// episodio para outro (abertura em 1 min num e em 8 min no outro); a comparacao acha o trecho em qualquer posicao.
const HEAD_MAX = 720;
const TAIL_MAX = 420; // creditos: ate 7 min do fim
const MARKS_TIMEOUT_MS = 6 * 60 * 1000;
const MAX_MARK_JOBS = Number(process.env.MAX_MARK_JOBS || 30);

const popcount = (x) => {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) & 0xff;
};

/** Trechos em que a e b tocam o mesmo som: { a, b, len } em pontos, para os deslocamentos mais provaveis. */
export function matchRuns(a, b, minSec) {
  const index = new Map();
  for (let j = 0; j < b.length; j++) {
    const l = index.get(b[j]);
    if (!l) index.set(b[j], [j]);
    else if (l.length < 8) l.push(j);
  }
  const votes = new Map();
  for (let i = 0; i < a.length; i++) for (const j of index.get(a[i]) || []) votes.set(j - i, (votes.get(j - i) || 0) + 1);
  const shifts = [...votes].filter(([, n]) => n >= 2).sort((x, y) => y[1] - x[1]).slice(0, 300);
  const gap = Math.round(FP_GAP / FP_STEP);
  const min = Math.round(minSec / FP_STEP);
  const runs = [];
  for (const [shift] of shifts) {
    let start = -1;
    let last = -1;
    const flush = () => start >= 0 && last - start + 1 >= min && runs.push({ a: start, b: start + shift, len: last - start + 1 });
    for (let i = Math.max(0, -shift), end = Math.min(a.length, b.length - shift); i < end; i++) {
      if (popcount(a[i] ^ b[i + shift]) > FP_BITS) continue;
      if (start >= 0 && i - last > gap) {
        flush();
        start = -1;
      }
      if (start < 0) start = i;
      last = i;
    }
    flush();
  }
  return runs;
}

const sec = (pts) => Math.round(pts * FP_STEP * 10) / 10;

/** Abertura nos dois comecos: o maior trecho igual com tamanho de abertura. [[ini, fim] de a, [ini, fim] de b] */
export function findIntro(a, b) {
  const best = matchRuns(a, b, INTRO_MIN)
    .filter((r) => r.len * FP_STEP <= INTRO_MAX)
    .sort((x, y) => y.len - x.len)[0];
  return best ? [[sec(best.a), sec(best.a + best.len)], [sec(best.b), sec(best.b + best.len)]] : null;
}

/**
 * Creditos nos dois finais. O ultimo bloco de som igual e o comeco dos creditos; se depois dele ainda ha mais
 * de POST_MIN segundos diferentes nos dois, e cena pos-creditos (ou previa), e o botao fica so para o fim.
 * Devolve [{ at, post } de a, { at, post } de b] com "at" em segundos dentro do pedaco analisado.
 */
export function findCredits(a, b) {
  const runs = matchRuns(a, b, 8);
  const side = (key, total) => {
    const spans = runs.map((r) => [r[key], r[key] + r.len]).sort((x, y) => x[0] - y[0]);
    const gap = Math.round(FP_GAP / FP_STEP);
    const blocks = [];
    for (const s of spans) {
      const lastBlock = blocks[blocks.length - 1];
      if (lastBlock && s[0] - lastBlock[1] <= gap) lastBlock[1] = Math.max(lastBlock[1], s[1]);
      else blocks.push([...s]);
    }
    const final = blocks.filter((x) => (x[1] - x[0]) * FP_STEP >= CREDITS_MIN).pop();
    if (!final) return null;
    return { at: sec(final[0]), post: (total - final[1]) * FP_STEP > POST_MIN };
  };
  const ma = side("a", a.length);
  const mb = side("b", b.length);
  return ma && mb ? [ma, mb] : null;
}

function run(cmd, args, { binary = false, timeoutMs = MARKS_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    let err = "";
    const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.stdout.on("data", (d) => out.push(d));
    p.stderr.on("data", (d) => (err = (err + d).slice(-400)));
    p.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      const buf = Buffer.concat(out);
      if (code !== 0 && !buf.length) return reject(new Error(err.trim() || `${cmd} saiu com ${code}`));
      resolve(binary ? buf : buf.toString("utf8"));
    });
  });
}

const netArgs = ["-user_agent", UA, "-protocol_whitelist", "http,https,tcp,tls,crypto,file"];

async function duration(u) {
  const out = await run("ffprobe", ["-v", "error", ...netArgs, "-show_entries", "format=duration", "-of", "csv=p=0", u]).catch(() => "");
  return Number(String(out).trim()) || 0;
}

async function fingerprint(u, from, len) {
  const buf = await run(
    "ffmpeg",
    ["-loglevel", "error", "-nostdin", ...netArgs, ...(from > 0 ? ["-ss", String(from)] : []), "-i", u, "-t", String(Math.round(len)), "-map", "0:a:0", "-ac", "1", "-f", "chromaprint", "-fp_format", "raw", "pipe:1"],
    { binary: true },
  );
  const pts = new Uint32Array(Math.floor(buf.length / 4));
  for (let i = 0; i < pts.length; i++) pts[i] = buf.readUInt32LE(i * 4);
  return pts;
}

/** Impressao do comeco e do fim de um episodio. */
async function episodePrint(u) {
  const dur = await duration(u);
  const head = await fingerprint(u, 0, dur ? Math.min(HEAD_MAX, dur / 2) : HEAD_MAX);
  if (head.length < 50) throw new Error("Sem audio no episodio");
  let tail = null;
  let tailFrom = 0;
  if (dur > 300) {
    const len = Math.min(TAIL_MAX, dur * 0.3);
    tailFrom = Math.max(0, dur - len);
    tail = await fingerprint(u, tailFrom, len).catch(() => null);
  }
  return { dur, head, tail, tailFrom };
}

/** Compara dois episodios e completa o que faltava em ma/mb (abertura, creditos). */
function compare(A, B, ma, mb) {
  if (!ma.intro || !mb.intro) {
    const intro = findIntro(A.head, B.head);
    if (intro) {
      ma.intro ||= intro[0];
      mb.intro ||= intro[1];
    }
  }
  if ((ma.credits == null || mb.credits == null) && A.tail && B.tail) {
    const cr = findCredits(A.tail, B.tail);
    if (cr) {
      if (ma.credits == null) Object.assign(ma, { credits: Math.round((A.tailFrom + cr[0].at) * 10) / 10, post: cr[0].post });
      if (mb.credits == null) Object.assign(mb, { credits: Math.round((B.tailFrom + cr[1].at) * 10) / 10, post: cr[1].post });
    }
  }
}

/** urls[0]: episodio pedido; urls[1]: vizinho; urls[2] (opcional): outro vizinho, so se faltar algo. */
export async function analyzeEpisodes(urls, printer = episodePrint) {
  const empty = (p) => ({ intro: null, credits: null, post: false, dur: Math.round(p?.dur || 0) });
  const A = await printer(urls[0]);
  const out = [empty(A)];
  for (let k = 1; k < urls.length; k++) {
    if (k > 1 && out[0].intro && out[0].credits != null) break;
    const B = await printer(urls[k]).catch((err) => {
      console.warn(`[marcas] episodio vizinho falhou: ${err.message}`);
      return null;
    });
    out[k] = empty(B);
    if (B) compare(A, B, out[0], out[k]);
  }
  return out;
}

const markJobs = new Map(); // chave -> { status, eps, error, at }
const markQueue = [];
let markBusy = false;

async function pumpMarks() {
  if (markBusy) return;
  const job = markQueue.shift();
  if (!job) return;
  markBusy = true;
  try {
    job.state.eps = await analyzeEpisodes(job.urls);
    job.state.status = "done";
    markStats.done++;
    if (job.state.eps.some((m) => m && (m.intro || m.credits != null))) markStats.found++;
  } catch (err) {
    job.state.status = "error";
    job.state.error = String(err.message || err).slice(0, 200);
    markStats.errors++;
    markStats.last_error = job.state.error;
    console.warn(`[marcas] falhou: ${job.state.error}`);
  }
  markStats.last_at = new Date().toISOString();
  job.state.at = Date.now();
  markBusy = false;
  setImmediate(pumpMarks);
}

/** /api/player/marks?u=<link1~link2~link3>&c&e&s: comeca a analise e responde na hora (pending/done/error). */
function marksRoute(url, res) {
  const { c, e, s } = Object.fromEntries(url.searchParams);
  const token = url.searchParams.get("u") || "";
  const urls = valid(c, e, token, s) ? token.split("~").map(open) : [];
  if (urls.length < 2 || urls.length > 3 || !urls.every((u) => /^https?:\/\//i.test(u))) return send(res, 403, "Link invalido ou expirado");
  const key = crypto.createHash("sha1").update(urls.join("|")).digest("hex");
  for (const [k, j] of markJobs) if (j.at && Date.now() - j.at > 6 * 3600 * 1000) markJobs.delete(k);
  let state = markJobs.get(key);
  if (!state || (state.status === "error" && Date.now() - state.at > 10 * 60 * 1000)) {
    if (markQueue.length >= MAX_MARK_JOBS) return json(res, 503, { status: "busy" });
    state = { status: "pending" };
    markJobs.set(key, state);
    markQueue.push({ urls, state });
    pumpMarks();
  }
  json(res, 200, { status: state.status, v: ANALYSIS_V, ...(state.eps ? { eps: state.eps } : {}), ...(state.error ? { error: state.error } : {}) });
}

// ---------- Situacao do servidor (aparece no painel admin, em Configuracoes) ----------
const STARTED = new Date().toISOString();
const markStats = { done: 0, found: 0, errors: 0, last_error: "", last_at: "" };
const VERSION = (() => {
  try {
    return crypto.createHash("sha1").update(fs.readFileSync(fileURLToPath(import.meta.url))).digest("hex").slice(0, 8);
  } catch {
    return "";
  }
})();
let ffInfo = null;

/** ffmpeg instalado, versao e se a impressao digital do audio (chromaprint) funciona de verdade. */
async function ffmpegInfo() {
  if (ffInfo && Date.now() - ffInfo.at < 10 * 60 * 1000) return ffInfo;
  const v = await run("ffmpeg", ["-hide_banner", "-version"]).catch(() => "");
  let fingerprint = false;
  if (v) {
    const fp = await run(
      "ffmpeg",
      ["-loglevel", "error", "-nostdin", "-f", "lavfi", "-i", "sine=frequency=440:duration=5", "-ac", "1", "-f", "chromaprint", "-fp_format", "raw", "pipe:1"],
      { binary: true },
    ).catch(() => Buffer.alloc(0));
    fingerprint = fp.length >= 40;
  }
  ffInfo = { at: Date.now(), installed: !!v, version: /ffmpeg version (\S+)/.exec(v)?.[1] || "", fingerprint };
  return ffInfo;
}

function updateLog() {
  try {
    return fs.readFileSync("/var/log/rtec-update.log", "utf8").trim().split("\n").slice(-6);
  } catch {
    return [];
  }
}

/** /api/player/status?c&e&s (assinado pelo painel com u="status"). */
async function statusRoute(url, res) {
  const { c, e, s } = Object.fromEntries(url.searchParams);
  if (!valid(c, e, "status", s)) return send(res, 403, "Link invalido ou expirado");
  const ff = await ffmpegInfo();
  json(res, 200, {
    ok: true,
    version: VERSION,
    started_at: STARTED,
    node: process.versions.node,
    ffmpeg: { installed: ff.installed, version: ff.version, fingerprint: ff.fingerprint },
    streaming,
    aac: aacRunning,
    lite: { sessions: liteSessions.size, max: MAX_LITE },
    marks: { queue: markQueue.length, busy: markBusy, ...markStats },
    update_log: updateLog(),
    monitor: { panel: PANEL_URL, ...monitor },
    refusals,
  });
}

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(body));
}

// ---------- Quem esta usando agora (Painel do admin) ----------
// O reprodutor manda um "ping" a cada minuto enquanto o app esta aberto (w=1 com video na tela). Fica so na
// memoria deste servidor (nada vai para o banco); aparelho sem ping ha mais de 3 min sai da conta.
const ONLINE_MS = 3 * 60_000;
const presence = new Map();
const KINDS = new Set(["tv", "phone", "computer"]);

function prunePresence() {
  const limit = Date.now() - ONLINE_MS;
  for (const [id, p] of presence) if (p.at < limit) presence.delete(id);
}

/** /api/player/ping?c&d&k&n&e&s(&w=1)(&x=1): assinado pelo painel com u="ping|<d>|<k>|<n>". */
function pingRoute(url, res) {
  const { c, d = "", k = "", n = "", e, s } = Object.fromEntries(url.searchParams);
  if (!d || !valid(c, e, `ping|${d}|${k}|${n}`, s)) return send(res, 403, "Link invalido ou expirado");
  const now = Date.now();
  const watching = url.searchParams.get("w") === "1";
  // x=1: o app fechou (aba fechada, saiu da conta).
  if (url.searchParams.get("x") === "1") presence.delete(d);
  else {
    const last = presence.get(d);
    const old = last && last.at >= now - ONLINE_MS ? last : null;
    if (!old && presence.size >= 20000) prunePresence();
    presence.set(d, {
      c,
      k: KINDS.has(k) ? k : "computer",
      n: n.slice(0, 80),
      at: now,
      w: watching,
      since: old?.since || now,
      w_since: watching ? (old?.w && old.w_since) || now : 0,
    });
  }
  res.writeHead(204, { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
  res.end();
}

/** /api/player/online?c&e&s (assinado pelo painel com u="online"): aparelhos com o app aberto agora. */
function onlineRoute(url, res) {
  const { c, e, s } = Object.fromEntries(url.searchParams);
  if (!valid(c, e, "online", s)) return send(res, 403, "Link invalido ou expirado");
  prunePresence();
  const iso = (t) => (t ? new Date(t).toISOString() : null);
  json(res, 200, {
    ok: true,
    window_seconds: ONLINE_MS / 1000,
    streaming,
    devices: [...presence].map(([d, p]) => ({ d, c: p.c, kind: p.k, name: p.n, watching: p.w, seen_at: iso(p.at), since: iso(p.since), watching_since: iso(p.w_since) })),
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://local");
  if (url.pathname === "/health") return send(res, 200, "ok");
  // Quantos videos passam por aqui agora (a atualizacao automatica espera chegar a 0 para reiniciar).
  // So para quem esta na propria maquina (o que vem da internet passa pelo Caddy, com X-Forwarded-For).
  if (url.pathname === "/active" && !req.headers["x-forwarded-for"]) return send(res, 200, String(streaming + liteSessions.size));
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Range", "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS" });
    return res.end();
  }
  if (url.pathname === "/api/player/marks") return marksRoute(url, res);
  if (url.pathname === "/api/player/status") return statusRoute(url, res);
  if (url.pathname === "/api/player/ping") return pingRoute(url, res);
  if (url.pathname === "/api/player/online") return onlineRoute(url, res);
  if (!["/api/player/proxy", "/api/player/aac", "/api/player/subs", "/api/player/lite"].includes(url.pathname)) return send(res, 404, "not found");
  const { c, e, s } = Object.fromEntries(url.searchParams);
  const token = url.searchParams.get("u") || "";
  const u = valid(c, e, token, s) ? open(token) : "";
  if (!/^https?:\/\//i.test(u)) return send(res, 403, "Link invalido ou expirado");
  if (url.pathname === "/api/player/subs") {
    if (url.searchParams.get("list")) return subsList(u, res);
    const i = Number(url.searchParams.get("i"));
    if (!Number.isInteger(i) || i < 0 || i > 99) return send(res, 400, "Legenda invalida");
    return subsTrack(u, i, Math.max(0, Number(url.searchParams.get("t")) || 0), req, res);
  }
  if (url.pathname === "/api/player/lite") return lite(u, url, req, res);
  streaming++;
  res.once("close", () => streaming--);
  if (url.pathname === "/api/player/aac") return aac(u, req, res);

  const controller = new AbortController();
  res.on("close", () => controller.abort());
  const headers = { "User-Agent": UA };
  if (req.headers.range) headers.Range = req.headers.range;
  let upstream;
  try {
    upstream = await fetch(u, { headers, signal: controller.signal, redirect: "follow" });
  } catch (err) {
    if (!controller.signal.aborted) console.warn(`[proxy] falha ao conectar em ${new URL(u).host}: ${err.cause?.code || err.message}`);
    return res.headersSent ? res.end() : send(res, 502, "Falha ao conectar na fonte");
  }
  if (!upstream.ok) {
    console.warn(`[proxy] fornecedor respondeu HTTP ${upstream.status} para ${new URL(u).host}`);
    refusals.unshift({ at: new Date().toISOString(), host: new URL(u).host, status: upstream.status, path: new URL(u).pathname.split("/")[1] || "" });
    refusals.length = Math.min(refusals.length, 20);
  }
  const type = upstream.headers.get("content-type") || "";
  if (/mpegurl/i.test(type) || /\.m3u8$/i.test(new URL(upstream.url).pathname)) {
    const text = await upstream.text();
    res.writeHead(upstream.status, { "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
    return res.end(rewriteHls(text, upstream.url, c));
  }
  const out = { "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges" };
  for (const h of ["content-type", "content-length", "content-range", "accept-ranges"]) {
    const v = upstream.headers.get(h);
    if (v) out[h] = v;
  }
  res.writeHead(upstream.status, out);
  if (!upstream.body) return res.end();
  Readable.fromWeb(upstream.body).on("error", () => res.end()).pipe(res);
});

// Monitor dos servidores (Admin > Servidores): a cada 5 min pede ao painel para testar os servidores das
// listas, assim o historico continua mesmo com a tela fechada. RTEC_PANEL_URL="" desliga.
const PANEL_URL = (process.env.RTEC_PANEL_URL ?? "https://r-tec-pink.vercel.app").replace(/\/+$/, "");
const MONITOR_EVERY_MS = 5 * 60_000;
const monitor = { last_ok_at: "", last_error: "" };
async function pingMonitor() {
  const e = Math.ceil(Date.now() / 1000) + 120;
  const q = new URLSearchParams({ c: "monitor", e: String(e), s: sign("monitor", e, "servers") });
  try {
    const r = await fetch(`${PANEL_URL}/api/servers/monitor?${q}`, { signal: AbortSignal.timeout(55_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    monitor.last_ok_at = new Date().toISOString();
    monitor.last_error = "";
  } catch (err) {
    monitor.last_error = `${new Date().toISOString()} ${err.message}`;
  }
}

if (isMain) {
  server.listen(PORT, HOST, () => console.log(`[proxy] RTec video rodando na porta ${PORT}`));
  if (PANEL_URL) {
    setTimeout(pingMonitor, 20_000);
    setInterval(pingMonitor, MONITOR_EVERY_MS).unref();
  }
}
