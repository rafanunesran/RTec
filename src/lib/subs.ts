import type { Channel } from "@/lib/api";

// Legendas que vem dentro do arquivo do filme/episodio (MKV/MP4). O navegador toca o video mas nao mostra essas
// legendas: o servidor de video (Oracle) le a faixa com o ffmpeg e manda em WebVTT, aos poucos, e aqui ela vira
// uma faixa de legenda do <video> (aparece em Configuracoes > Legendas como qualquer outra).

/** Situacao, para o painel de legendas: procurando, nenhuma no arquivo, ou sem servidor para ler. */
export type SubsStatus = "" | "loading" | "none" | "image" | "error";

type Info = { subs: { i: number; lang: string; title: string; codec: string }[]; image_subs?: number; audio?: string[] };
type Dead = TextTrack & { rtecDead?: boolean };

const PT = /^(pt|por|pob|pt-br|ptbr)$/i;
const PT_TITLE = /portug|brasil|brazil|pt-?br/i;
const LEGENDADO = /\[L\]|\(L\)|\blegendad|\bleg\b/i;

const LANG_NAMES: Record<string, string> = {
  pt: "Português", por: "Português", pob: "Português", "pt-br": "Português",
  en: "Inglês", eng: "Inglês", es: "Espanhol", spa: "Espanhol", ja: "Japonês", jpn: "Japonês",
  fr: "Francês", fre: "Francês", fra: "Francês", it: "Italiano", ita: "Italiano", de: "Alemão", ger: "Alemão", deu: "Alemão",
};

/** Link de leitura de legendas no servidor de video (mesma assinatura do link do proxy, outro caminho). */
export function subsLink(channel: Channel): string {
  for (const l of [channel.fallback, channel.src, channel.alt]) {
    if (!l) continue;
    try {
      const u = new URL(l, location.href);
      if (u.origin === location.origin || u.pathname !== "/api/player/proxy") continue;
      u.pathname = "/api/player/subs";
      return u.href;
    } catch {
      /* link invalido */
    }
  }
  return "";
}

/** Tempo "00:01:02.500" ou "01:02.500" em segundos. */
const secs = (t: string) => t.split(":").reduce((acc, p) => acc * 60 + Number(p), 0);

/** Le os blocos WebVTT completos do texto e devolve o resto (bloco ainda chegando). */
export function parseVtt(buf: string, add: (start: number, end: number, text: string) => void): string {
  const parts = buf.replace(/\r/g, "").split(/\n\n+/);
  const rest = parts.pop() ?? "";
  for (const block of parts) {
    const lines = block.split("\n");
    const at = lines.findIndex((l) => l.includes("-->"));
    if (at < 0) continue;
    const m = lines[at].match(/([\d:.]+)\s*-->\s*([\d:.]+)/);
    if (!m) continue;
    const text = lines.slice(at + 1).join("\n").trim();
    if (text) add(secs(m[1]), secs(m[2]), text);
  }
  return rest;
}

/**
 * Procura legendas dentro do arquivo e cria as faixas no <video>. Legendado (ou audio sem portugues) ja liga a
 * legenda em portugues (ou a unica). Devolve a funcao que desliga tudo.
 */
export function embeddedSubs(video: HTMLVideoElement, channel: Channel): () => void {
  const base = subsLink(channel);
  const ctrl = new AbortController();
  const loaders: (() => void)[] = [];
  const ours: Dead[] = [];
  const has = () => Array.from(video.textTracks).some((t) => (t.kind === "subtitles" || t.kind === "captions") && !(t as Dead).rtecDead);
  // O navegador ja mostra as legendas do arquivo (ex: Safari) ou nao ha servidor de video: nada a fazer.
  if (has()) return () => {};
  if (!base) {
    video.dataset.subs = "error";
    return () => delete video.dataset.subs;
  }
  video.dataset.subs = "loading";

  (async () => {
    let info: Info;
    try {
      const r = await fetch(`${base}&list=1`, { signal: AbortSignal.any ? AbortSignal.any([ctrl.signal, AbortSignal.timeout(30000)]) : ctrl.signal });
      if (!r.ok) throw new Error(String(r.status));
      info = await r.json();
    } catch {
      if (!ctrl.signal.aborted) video.dataset.subs = "error";
      return;
    }
    if (ctrl.signal.aborted) return;
    if (!info.subs?.length) {
      video.dataset.subs = info.image_subs ? "image" : "none";
      return;
    }
    video.dataset.subs = "";
    const names = new Map<string, number>();
    for (const s of info.subs) {
      const lang = s.lang.toLowerCase();
      let label = s.title || LANG_NAMES[lang] || s.lang || "Legenda";
      const n = (names.get(label) || 0) + 1;
      names.set(label, n);
      if (n > 1) label += ` ${n}`;
      const tt = video.addTextTrack("subtitles", label, s.lang || undefined) as Dead;
      tt.mode = "disabled";
      ours.push(tt);
      loaders.push(trackLoader(video, tt, `${base}&i=${s.i}`, ctrl.signal));
    }
    const sync = () => ours.forEach((t, n) => t.mode === "showing" && loaders[n]());
    video.textTracks.addEventListener("change", sync);
    ctrl.signal.addEventListener("abort", () => video.textTracks.removeEventListener("change", sync));
    // Liga sozinho quando o titulo e legendado ou o audio nao e em portugues.
    const audioPt = info.audio?.some((l) => PT.test(l));
    const audioKnown = info.audio?.some((l) => l && l !== "und");
    if (LEGENDADO.test(channel.name) || (audioKnown && !audioPt)) {
      const n = info.subs.findIndex((s) => PT.test(s.lang) || PT_TITLE.test(s.title));
      const pick = n >= 0 ? n : info.subs.length === 1 ? 0 : -1;
      if (pick >= 0) {
        ours[pick].mode = "showing";
        loaders[pick]();
      }
    }
  })();

  return () => {
    ctrl.abort();
    for (const t of ours) {
      t.mode = "disabled";
      t.rtecDead = true;
      for (const c of Array.from(t.cues || [])) t.removeCue(c);
    }
    delete video.dataset.subs;
  };
}

/**
 * Carrega a faixa quando ela e ligada: le do ponto atual do video ate o fim. Se o usuario pular para um trecho
 * que ainda nao chegou, recomeca a leitura dali (as falas ja lidas ficam).
 */
function trackLoader(video: HTMLVideoElement, tt: TextTrack, url: string, signal: AbortSignal) {
  const seen = new Set<string>();
  const done: [number, number][] = []; // trechos ja lidos inteiros
  let cur: { from: number; to: number; ctrl: AbortController } | null = null;
  let started = false;

  const covered = (t: number) => done.some(([a, b]) => t >= a - 2 && t <= b) || (!!cur && t >= cur.from - 2 && t <= cur.to + 90);

  const read = async (from: number) => {
    cur?.ctrl.abort();
    const me = { from, to: from, ctrl: new AbortController() };
    cur = me;
    const stop = () => me.ctrl.abort();
    signal.addEventListener("abort", stop);
    let ended = false;
    try {
      const r = await fetch(`${url}&t=${Math.floor(from)}`, { signal: me.ctrl.signal });
      if (!r.ok || !r.body) throw new Error(String(r.status));
      const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
      const add = (a: number, b: number, text: string) => {
        me.to = Math.max(me.to, a);
        const key = `${a.toFixed(2)}|${text}`;
        if (seen.has(key)) return;
        seen.add(key);
        try {
          tt.addCue(new VTTCue(a, b, text.replace(/<(?!\/?[biu]>)[^>]*>/g, "")));
        } catch {
          /* fala invalida */
        }
      };
      let buf = "";
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        buf = parseVtt(buf + value, add);
      }
      parseVtt(buf + "\n\n", add);
      ended = true;
    } catch {
      /* cancelado ou falhou: fica com o que chegou */
    }
    signal.removeEventListener("abort", stop);
    done.push([from, ended ? Infinity : me.to]);
    if (cur === me) cur = null;
  };

  const onSeek = () => {
    if (tt.mode !== "showing" || signal.aborted) return;
    if (!covered(video.currentTime)) void read(video.currentTime);
  };

  return () => {
    if (signal.aborted) return;
    if (!started) {
      started = true;
      video.addEventListener("seeking", onSeek);
      signal.addEventListener("abort", () => video.removeEventListener("seeking", onSeek));
    }
    if (!covered(video.currentTime)) void read(video.currentTime);
  };
}
