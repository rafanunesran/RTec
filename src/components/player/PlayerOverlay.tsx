import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Settings,
  ChevronsRight,
  Cast,
  Heart,
  ListRestart,
  ListVideo,
  Maximize,
  Minimize,
  Expand,
  Shrink,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { api, type Channel, type EpisodeMarks, type Version } from "@/lib/api";
import { singleVersion, sourceLabels } from "@/lib/versions";
import { cn } from "@/lib/utils";
import { fraction, resumeAt, saveProgress, WATCHED_AT } from "@/lib/progress";
import VideoPlayer, { type BoostState } from "@/components/VideoPlayer";
import { liteLink, onMobileData, saveSaverMode, saverActive, saverMode, watchConnection, type SaverMode } from "@/lib/datasaver";
import { readTracks, setAudioTrack, setTextTrack, type Track } from "@/lib/tracks";
import { boostSaved, saveBoost } from "@/lib/boost";
import { restorePortrait } from "@/lib/orientation";
import { setSystemBars } from "@/lib/systembars";
import { tvNavigationOn, tvScreenOn } from "@/lib/tvnav";

const fsElement = () =>
  document.fullscreenElement ?? (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ?? null;

const canFullscreen = () =>
  !!(document.documentElement.requestFullscreen || (document.documentElement as HTMLElement & { webkitRequestFullscreen?: unknown }).webkitRequestFullscreen);

async function enterFullscreen(el: HTMLElement) {
  const req = el.requestFullscreen?.bind(el) ?? (el as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> }).webkitRequestFullscreen?.bind(el);
  try {
    await req?.({ navigationUI: "hide" } as FullscreenOptions);
  } catch {
    /* iPhone e alguns navegadores nao deixam: o player continua ocupando a tela toda */
  }
}

function exitFullscreen() {
  if (!fsElement()) return;
  (document.exitFullscreen?.bind(document) ?? (document as Document & { webkitExitFullscreen?: () => void }).webkitExitFullscreen?.bind(document))?.();
}

/** Celular/tablet: controles grandes no meio da tela e toque duplo nas laterais para voltar/avancar. */
const touchScreen = () => !tvScreenOn() && typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;


// Preencher a tela (corta as bordas, sem faixas pretas) ou mostrar o quadro inteiro: lembrado no aparelho.
const FILL_KEY = "rtec:player-fill";
const fillSaved = () => {
  try {
    return localStorage.getItem(FILL_KEY) === "1";
  } catch {
    return false;
  }
};

const clock = (s: number) => {
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};

type Ep = Channel & { season?: number; episode?: number };

/**
 * Player em tela cheia por cima do catalogo. Abre em fullscreen (no celular vira para paisagem), tem
 * controles proprios (pausa, voltar/avancar 10 s, barra de tempo, anterior/proximo, recomecar, lista de
 * episodios ou canais, audio e legendas) que funcionam no toque, no mouse/teclado e no controle remoto, e,
 * em series, oferece "Proximo episodio" no fim e passa sozinho para o proximo.
 */
export default function PlayerOverlay({
  channel,
  next,
  prev,
  playlist,
  onPick,
  favorite,
  onFavorite,
  onNext,
  onClose,
  info,
  onCast,
  onVersion,
  onSource,
  upNext,
  onUpNext,
  onFinished,
  children,
}: {
  channel: Channel;
  next?: Channel | null;
  prev?: Channel | null;
  /** Episodios da serie ou canais da lista do que esta tocando (botao EPs/Canais). */
  playlist?: Channel[] | null;
  /** Escolheu outro episodio/canal (anterior, proximo ou na lista). */
  onPick?: (c: Channel) => void;
  favorite: boolean;
  onFavorite: () => void;
  onNext: (c: Channel) => void;
  onClose: () => void;
  info?: ReactNode;
  /** Passar para outro aparelho (TV) do ponto onde esta. */
  onCast?: () => void;
  /** Trocou a versao (dublado, legendado, 4K...): continua do mesmo ponto. */
  onVersion?: (v: Version) => void;
  /** Trocou na mao para outra lista que tem o mesmo titulo (n = posicao em channel.more, a partir de 1). */
  onSource?: (n: number) => void;
  /** "Minha fila": proximo titulo da fila, oferecido quando o filme ou a serie (ultimo EP) termina. */
  upNext?: Channel | null;
  onUpNext?: (c: Channel) => void;
  /** O filme ou o ultimo episodio da serie terminou (sai da fila). */
  onFinished?: () => void;
  /** Janelas abertas por cima do player (ficam dentro dele para aparecer em tela cheia). */
  children?: ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const tv = tvScreenOn();
  const [touch] = useState(touchScreen);
  const [remaining, setRemaining] = useState<number | null>(null); // segundos para acabar
  const [countdown, setCountdown] = useState<number | null>(null); // contagem para o proximo episodio
  const [chrome, setChrome] = useState(true); // controles visiveis
  const hideTimer = useRef<ReturnType<typeof setTimeout>>();
  const [boost, setBoost] = useState(boostSaved); // reforco de volume (fica lembrado no aparelho)
  const [boostState, setBoostState] = useState<BoostState>("off");
  const [notice, setNotice] = useState("");
  const noticeTimer = useRef<ReturnType<typeof setTimeout>>();
  const [panel, setPanel] = useState<"list" | "tracks" | null>(null);
  const [st, setSt] = useState({ paused: false, pos: 0, dur: 0, muted: false, volume: 1 });
  const [tracks, setTracks] = useState<{ audio: Track[]; text: Track[]; subs?: string }>({ audio: [], text: [] });
  const [fs, setFs] = useState(false);
  const [scrub, setScrub] = useState<number | null>(null); // posicao sendo escolhida na barra de tempo
  const [fill, setFill] = useState(fillSaved); // preencher a tela (sem faixas pretas)
  const [saver, setSaver] = useState<SaverMode>(saverMode); // Economizar dados (lib/datasaver.ts)
  const [, setNet] = useState(0); // trocou Wi-Fi <-> dados moveis
  const pinch = useRef<number | null>(null); // distancia inicial do gesto de pinca
  const scrubTimer = useRef<ReturnType<typeof setTimeout>>();
  const playRef = useRef<HTMLButtonElement>(null);
  const switchAt = useRef<{ id: string; at: number } | null>(null); // trocou de versao: segue do mesmo ponto
  const seekRef = useRef<HTMLInputElement>(null);

  const say = (msg: string) => {
    setNotice(msg);
    clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(""), 3000);
  };
  const toggleBoost = () => {
    const on = !boost;
    setBoost(on);
    saveBoost(on);
    if (!on) say("Reforço de volume desligado");
  };
  const onBoost = useCallback(
    (s: BoostState) => {
      setBoostState(s);
      if (s === "on") say("Reforço de volume ligado");
      else if (s === "pending") say("Ligando o reforço de volume…");
      else if (s === "needs-key") say(tvScreenOn() ? "Aperte OK para ligar o reforço de volume" : "Toque na tela para ligar o reforço de volume");
      else if (s === "unavailable") say("Este canal não permite o reforço de volume");
    },
    [],
  );

  const video = () => rootRef.current?.querySelector("video") ?? null;
  const isVod = channel.kind !== "live" && channel.kind !== "radio";
  const canSeek = isVod && st.dur > 0;
  const canSave = isVod && !!liteLink(channel);
  const lite = canSave && saverActive(saver);
  // "So nos dados moveis": saiu do Wi-Fi (ou voltou) com o video aberto, troca a qualidade do mesmo ponto.
  useEffect(() => {
    if (saver !== "mobile" || !canSave) return;
    return watchConnection(() => {
      const v = video();
      if (v && v.duration > 0) switchAt.current = { id: channel.id, at: v.currentTime };
      setNet((n) => n + 1);
    });
  }, [saver, canSave, channel.id]);
  const changeSaver = (m: SaverMode) => {
    const v = video();
    if (v && isVod && v.duration > 0) {
      saveProgress(channel, v.currentTime, v.duration);
      switchAt.current = { id: channel.id, at: v.currentTime };
    }
    saveSaverMode(m);
    setSaver(m);
    setPanel(null);
    if (!saverActive(m)) say(m === "mobile" ? "Economiza só nos dados móveis (agora está no Wi-Fi)" : "Qualidade original");
  };
  const onLite = useCallback((s: "on" | "fallback") => {
    say(s === "on" ? "Economizando dados: vídeo em até 720p" : "Servidor ocupado agora: tocando na qualidade original");
  }, []);

  const togglePlay = () => {
    const v = video();
    if (!v) return;
    if (v.paused) void v.play().catch(() => {});
    else v.pause();
  };
  const seekTo = (t: number) => {
    const v = video();
    if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return;
    v.currentTime = Math.max(0, Math.min(v.duration - 1, t));
    setSt((s) => ({ ...s, pos: v.currentTime }));
  };
  const seekBy = (s: number) => {
    const v = video();
    if (v && isVod) {
      seekTo(v.currentTime + s);
      say(s < 0 ? `−${Math.abs(s)} s` : `+${s} s`);
    }
  };
  /** Escolhendo o ponto na barra de tempo: mostra a posicao e so pula quando o usuario para de mexer. */
  const scrubTo = (t: number, wait: number) => {
    setScrub(t);
    clearTimeout(scrubTimer.current);
    scrubTimer.current = setTimeout(() => {
      seekTo(t);
      setScrub(null);
    }, wait);
  };
  const restart = () => {
    seekTo(0);
    void video()?.play().catch(() => {});
    say("Recomeçando do início");
  };
  const toggleFullscreen = () => (fsElement() ? exitFullscreen() : rootRef.current && enterFullscreen(rootRef.current));
  const toggleMute = () => {
    const v = video();
    if (v) v.muted = !v.muted;
  };
  const changeVolume = (d: number) => {
    const v = video();
    if (!v) return;
    v.muted = false;
    v.volume = Math.max(0, Math.min(1, v.volume + d));
    say(`Volume ${Math.round(v.volume * 100)}%`);
  };
  const pick = (c: Channel) => {
    setPanel(null);
    onPick?.(c);
  };

  // Fullscreen ao abrir; o botao "voltar" do celular fecha o player.
  useEffect(() => {
    if (rootRef.current) enterFullscreen(rootRef.current);
    history.pushState({ rtecPlayer: true }, "");
    const onPop = () => onCloseRef.current();
    window.addEventListener("popstate", onPop);
    const onFs = () => setFs(!!fsElement());
    document.addEventListener("fullscreenchange", onFs);
    document.addEventListener("webkitfullscreenchange", onFs);
    return () => {
      window.removeEventListener("popstate", onPop);
      document.removeEventListener("fullscreenchange", onFs);
      document.removeEventListener("webkitfullscreenchange", onFs);
      exitFullscreen();
      // Ao fechar o player, o aviso de "saiu da tela cheia" pode chegar depois: volta para retrato aqui.
      restorePortrait();
    };
  }, []);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const close = useCallback(() => {
    if (history.state?.rtecPlayer) history.back();
    else onClose();
  }, [onClose]);

  useEffect(() => {
    setRemaining(null);
    setCountdown(null);
    autoCount.current = false;
    cancelled.current = false;
    setScrub(null);
    setSt((s) => ({ ...s, pos: 0, dur: 0 }));
  }, [channel.id]);

  // Pular intro / Proximo EP nos creditos: o servidor descobre os tempos pelo audio. Na primeira vez de uma
  // temporada ele ainda esta analisando (pending): pergunta de novo algumas vezes enquanto o episodio toca.
  const [marks, setMarks] = useState<EpisodeMarks | null>(null);
  useEffect(() => {
    setMarks(null);
    const ep = channel as Ep;
    if (ep.kind !== "series" || !ep.parent_series || !ep.episode) return;
    const q = new URLSearchParams({ series: ep.parent_series, season: String(ep.season ?? 0), episode: String(ep.episode), name: ep.group || "" });
    // 1a pergunta (quick): na hora, so o que ja esta pronto, sem abrir conexao no fornecedor. A analise pelo
    // audio so comeca depois que o video ja esta tocando, para nao atrasar o carregamento do inicio; ela baixa
    // minutos de dois episodios do fornecedor, entao pergunta de novo por ate ~30 min enquanto toca.
    const waits = [30, 45, 60, 90, 90, 90, 120, 120, 120, 180, 180, 180, 240, 240];
    let n = 0;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = (quick: boolean) =>
      api
        .get<{ marks: EpisodeMarks | null; pending?: boolean }>(`/api/player/marks?${q}${quick ? "&quick=1" : ""}`)
        .then((r) => {
          if (stop) return;
          setMarks(r.marks);
          if (!r.pending) return;
          if (quick) waitPlaying();
          else if (n < waits.length) timer = setTimeout(() => ask(false), waits[n++] * 1000);
        })
        .catch(() => {});
    const waitPlaying = () => {
      const v = video();
      if (v && !v.paused && v.readyState >= 3 && v.currentTime > 0) timer = setTimeout(() => ask(false), 8000);
      else timer = setTimeout(waitPlaying, 2000);
    };
    ask(true);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel.id]);

  // Estado do video para os controles (o <video> pode ser trocado pelo reprodutor, por isso e lido sempre).
  useEffect(() => {
    let n = 0;
    const read = () => {
      const v = video();
      if (!v) return;
      setSt((s) => {
        const next = { paused: v.paused, pos: v.currentTime, dur: Number.isFinite(v.duration) ? v.duration : 0, muted: v.muted, volume: v.volume };
        return s.paused === next.paused && Math.abs(s.pos - next.pos) < 0.2 && s.dur === next.dur && s.muted === next.muted && s.volume === next.volume ? s : next;
      });
      if (n++ % 4 === 0) {
        const t = { ...readTracks(v), subs: v.dataset.subs || "" };
        setTracks((old) => (JSON.stringify(old) === JSON.stringify(t) ? old : t));
      }
    };
    read();
    const t = setInterval(read, 250);
    return () => clearInterval(t);
  }, []);

  // Contagem regressiva para o proximo episodio: 13 s quando o botao aparece nos creditos (para enquanto
  // o video esta pausado) e 5 s quando o video termina. Cancelada no X, nao volta neste episodio.
  const autoCount = useRef(false);
  const cancelled = useRef(false);
  useEffect(() => {
    if (countdown === null || !next) return;
    if (countdown <= 0) {
      // Zera junto com a troca: senao, no proximo episodio a contagem em 0 pularia de novo.
      setCountdown(null);
      onNext(next);
      return;
    }
    if (autoCount.current && st.paused) return;
    const t = setTimeout(() => setCountdown((c) => (c === null ? c : c - 1)), 1000);
    return () => clearTimeout(t);
  }, [countdown, next, onNext, st.paused]);

  const showChrome = () => {
    setChrome(true);
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setChrome(false), tv ? 5000 : 3500);
  };
  const hideChrome = () => {
    clearTimeout(hideTimer.current);
    setChrome(false);
  };
  useEffect(() => {
    showChrome();
    return () => clearTimeout(hideTimer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel.id]);
  // Pausado, com uma janela aberta ou escolhendo o ponto na barra de tempo, os controles ficam na tela.
  const shown = chrome || st.paused || panel !== null || scrub !== null;

  // App Android: barras do sistema (hora, notificacoes, gestos) escondidas com o player aberto. Aparecem
  // junto com os controles quando o cliente toca na tela e somem de novo 2 s depois.
  useEffect(() => {
    if (tv) return;
    if (!shown) {
      setSystemBars(true, false);
      return;
    }
    setSystemBars(true, true);
    const t = setTimeout(() => setSystemBars(true, false), 2000);
    return () => clearTimeout(t);
  }, [shown, tv]);
  useEffect(() => {
    if (tv) return;
    // Voltou de outro app: o Android mostra as barras de novo.
    const onVis = () => document.visibilityState === "visible" && setSystemBars(true, false);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      setSystemBars(false, true);
    };
  }, [tv]);

  const changeFill = (on: boolean) => {
    setFill(on);
    try {
      localStorage.setItem(FILL_KEY, on ? "1" : "0");
    } catch {
      /* sem armazenamento: vale so agora */
    }
    say(on ? "Preenchendo a tela" : "Vídeo inteiro na tela");
  };
  // Pinca com dois dedos: abrir preenche a tela, fechar mostra o video inteiro.
  const touchDist = (t: React.TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  const onTouchStart = (e: React.TouchEvent) => {
    pinch.current = e.touches.length === 2 ? touchDist(e.touches) : null;
  };
  const onTouchMove = (e: React.TouchEvent) => {
    if (pinch.current === null || e.touches.length !== 2) return;
    const r = touchDist(e.touches) / pinch.current;
    if (r > 1.15 || r < 0.87) {
      pinch.current = null;
      if (r > 1 !== fill) changeFill(r > 1);
    }
  };

  const nearEnd = isVod && next && remaining !== null && remaining < 45;
  // Fim do filme / da serie com algo na "Minha fila": pergunta se ja quer comecar o proximo (sem contagem).
  const [ended, setEnded] = useState(false);
  const [queueDismissed, setQueueDismissed] = useState(false);
  useEffect(() => {
    setEnded(false);
    setQueueDismissed(false);
  }, [channel.id]);
  const showQueue =
    isVod && !next && !!upNext && !!onUpNext && !queueDismissed && (ended || (remaining !== null && remaining < 45) || (marks?.credits != null && !marks.post && st.pos >= marks.credits));
  const queueRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (showQueue && tvNavigationOn()) queueRef.current?.focus({ preventScroll: true });
  }, [showQueue]);
  // Com os creditos conhecidos, o "Proximo episodio" aparece quando eles comecam; com cena pos-creditos,
  // so no fim do video. Sem dados, como antes: nos ultimos 45 s.
  const atCredits = isVod && marks?.credits != null && !marks.post && st.pos >= marks.credits;
  const offerNext = !!next && (atCredits || (!!nearEnd && !marks?.post && marks?.credits == null));
  const showNext = !!next && (countdown !== null || offerNext);
  // Aviso junto do "Proximo episodio": faltando 3, 2 ou 1 episodio para a proxima temporada (ou para o fim
  // da serie, na ultima), e "Temporada N" quando o proximo ja abre outra temporada.
  const seasonNote = useMemo(() => {
    if (channel.kind !== "series" || !next || !playlist) return null;
    const eps = playlist as Ep[];
    const i = eps.findIndex((e) => e.id === channel.id);
    if (i < 0) return null;
    const season = eps[i].season ?? 0;
    const after = eps.slice(i + 1);
    const nextSeason = (next as Ep).season ?? 0;
    if (nextSeason !== season) return `Começa a temporada ${nextSeason}`;
    const left = after.filter((e) => (e.season ?? 0) === season).length;
    if (left > 3) return null;
    const more = after.some((e) => (e.season ?? 0) !== season);
    const end = more ? "para a próxima temporada" : "para o fim da série";
    return left === 1 ? `Falta 1 episódio ${end}` : `Faltam ${left} episódios ${end}`;
  }, [channel.kind, channel.id, next, playlist]);
  useEffect(() => {
    if (offerNext && countdown === null && !cancelled.current) {
      autoCount.current = true;
      setCountdown(13);
    } else if (!offerNext && countdown !== null && autoCount.current) {
      // Voltou para antes dos creditos: a contagem para.
      autoCount.current = false;
      setCountdown(null);
    }
  }, [offerNext, countdown]);
  const intro = isVod ? marks?.intro : null;
  // So depois que o video comecou a tocar (abertura logo no 0:00 tambem): pular antes disso nao funciona e
  // atrapalharia o carregamento.
  const showIntro = !!intro && countdown === null && st.dur > 0 && st.pos >= Math.max(intro[0], 0.5) && st.pos < intro[1] - 2;
  const skipIntro = () => {
    if (!intro) return;
    setIntroCount(null);
    // Cai 1 s antes do fim da abertura: da para ver que pulou e nao perde a cena inicial.
    seekTo(Math.max(intro[0], intro[1] - 1));
    say("Abertura pulada");
  };
  // Abertura: pula sozinho depois de 5 s (para enquanto pausado); o botao vira "Cancelar". Cancelada, fica
  // so o botao "Pular intro" ate o fim desse episodio.
  const [introCount, setIntroCount] = useState<number | null>(null);
  const [introCancelled, setIntroCancelled] = useState(false);
  useEffect(() => {
    setIntroCount(null);
    setIntroCancelled(false);
  }, [channel.id]);
  useEffect(() => {
    if (showIntro && !introCancelled && introCount === null) setIntroCount(5);
    else if (!showIntro && introCount !== null) setIntroCount(null);
  }, [showIntro, introCancelled, introCount]);
  useEffect(() => {
    if (introCount === null || st.paused) return;
    if (introCount <= 0) {
      skipIntro();
      return;
    }
    const t = setTimeout(() => setIntroCount((c) => (c === null ? c : c - 1)), 1000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [introCount, st.paused]);

  // Controle remoto: os botoes "Pular intro" e "Proximo episodio" ja aparecem selecionados, entao um OK basta.
  const nextRef = useRef<HTMLButtonElement>(null);
  const introRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (showNext && tvNavigationOn()) nextRef.current?.focus({ preventScroll: true });
  }, [showNext]);
  useEffect(() => {
    if (showIntro && tvNavigationOn()) introRef.current?.focus({ preventScroll: true });
  }, [showIntro]);

  // TV: quando os controles somem, tira a selecao deles para o OK voltar a pausar/continuar
  // (senao o OK "clicaria" um botao invisivel).
  useEffect(() => {
    if (shown || !tv) return;
    const a = document.activeElement as HTMLElement | null;
    if (a && a !== nextRef.current && a !== introRef.current && rootRef.current?.contains(a)) a.blur();
  }, [shown, tv]);

  // Teclas: qualquer uma mostra os controles. Na TV, ▼ leva aos botoes de baixo e, na barra de tempo,
  // ◀ ▶ andam no video (segurando, anda mais rapido). No computador, atalhos como no YouTube.
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    showChrome();
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const target = e.target instanceof HTMLElement ? e.target : null;
    const k = e.key;
    const left = k === "ArrowLeft" || k === "Left" || e.keyCode === 37;
    const right = k === "ArrowRight" || k === "Right" || e.keyCode === 39;
    const down = k === "ArrowDown" || k === "Down" || e.keyCode === 40;
    const up = k === "ArrowUp" || k === "Up" || e.keyCode === 38;

    if (panel) {
      if (k === "Escape") {
        e.preventDefault();
        setPanel(null);
      }
      return;
    }
    // Barra de tempo selecionada: ◀ ▶ escolhem o ponto (10 s por toque, mais rapido segurando).
    if (target === seekRef.current && (left || right) && canSeek) {
      e.preventDefault();
      const step = e.repeat ? Math.max(30, Math.round(st.dur / 100)) : 10;
      const base = scrub ?? video()?.currentTime ?? 0;
      scrubTo(Math.max(0, Math.min(st.dur - 1, base + (right ? step : -step))), 600);
      return;
    }
    if (tvNavigationOn()) {
      const inside = !!target && target !== document.body && !!rootRef.current?.contains(target);
      if (tv && down && !inside) {
        e.preventDefault();
        (playRef.current ?? seekRef.current)?.focus({ preventScroll: true });
      }
      return;
    }
    // Computador/celular com teclado.
    if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return;
    if (k === " " || k === "k" || k === "K") {
      if (k === " " && target?.tagName === "BUTTON") return;
      e.preventDefault();
      togglePlay();
    } else if (left || right) {
      e.preventDefault();
      seekBy(right ? 10 : -10);
    } else if (up || down) {
      e.preventDefault();
      changeVolume(up ? 0.1 : -0.1);
    } else if (k === "f" || k === "F") toggleFullscreen();
    else if (k === "m" || k === "M") toggleMute();
    else if (k === "N" && e.shiftKey && next) pick(next);
    else if (k === "P" && e.shiftKey && prev) pick(prev);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keys.current(e);
    // Fase de captura: roda antes da navegacao do controle remoto (lib/tvnav).
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // Toque na tela: mostra/esconde os controles; toque duplo nas laterais volta/avanca 10 s.
  // Mouse: clique pausa/continua, clique duplo entra/sai da tela cheia.
  const tap = useRef({ t: 0, type: "" });
  const onSurface = (e: React.MouseEvent<HTMLDivElement>) => {
    if (tv) return;
    if (tap.current.type === "mouse") {
      togglePlay();
      showChrome();
      return;
    }
    const r = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;
    const side = x < 0.35 ? -1 : x > 0.65 ? 1 : 0;
    const now = Date.now();
    if (now - tap.current.t < 350 && side && isVod) {
      tap.current.t = 0;
      seekBy(side * 10);
      showChrome();
      return;
    }
    tap.current.t = now;
    if (chrome) hideChrome();
    else showChrome();
  };

  const vodLabel = channel.kind === "series" ? "episódio" : "canal";
  const prevLabel = channel.kind === "series" ? "Episódio anterior" : "Canal anterior";
  const nextLabel = channel.kind === "series" ? "Próximo episódio" : "Próximo canal";
  const listLabel = channel.kind === "series" ? "Episódios" : "Canais";
  // Filmes e episodios sempre mostram a versao, mesmo quando so existe uma.
  const versions = !isVod ? null : channel.versions?.length && onVersion ? channel.versions : [singleVersion(channel)];
  const pos = scrub ?? st.pos;

  const playBtn = (big?: boolean) => (
    <CtlButton
      btnRef={playRef}
      onClick={togglePlay}
      label={st.paused ? "Continuar" : "Pausar"}
      className={big ? "h-16 w-16 bg-white text-black hover:bg-white/90" : "bg-white text-black hover:bg-white/90"}
    >
      {st.paused ? <Play className={cn("fill-current", big ? "h-8 w-8" : "h-5 w-5")} /> : <Pause className={cn("fill-current", big ? "h-8 w-8" : "h-5 w-5")} />}
    </CtlButton>
  );
  const skipBtns = (big?: boolean) => {
    const size = big ? "h-12 w-12" : undefined;
    const icon = big ? "h-6 w-6" : "h-5 w-5";
    return {
      prev: prev && onPick && (
        <CtlButton onClick={() => pick(prev)} label={prevLabel} className={size}>
          <SkipBack className={cn(icon, "fill-current")} />
        </CtlButton>
      ),
      back: isVod && (
        <CtlButton onClick={() => seekBy(-10)} label="Voltar 10 segundos" className={size}>
          <TenIcon icon={RotateCcw} className={icon} />
        </CtlButton>
      ),
      fwd: isVod && (
        <CtlButton onClick={() => seekBy(10)} label="Avançar 10 segundos" className={size}>
          <TenIcon icon={RotateCw} className={icon} />
        </CtlButton>
      ),
      next: next && onPick && (
        <CtlButton onClick={() => pick(next)} label={nextLabel} className={size}>
          <SkipForward className={cn(icon, "fill-current")} />
        </CtlButton>
      ),
    };
  };
  const center = skipBtns(true);
  const bar = skipBtns();

  return (
    <div
      ref={rootRef}
      data-tv-scope="50"
      className={cn("fixed inset-0 z-50 flex flex-col bg-black text-white", !shown && !tv && "cursor-none")}
      onPointerMove={(e) => e.pointerType === "mouse" && showChrome()}
      onPointerDown={(e) => (tap.current.type = e.pointerType)}
    >
      <VideoPlayer
        key={`${channel.id}|${channel.tag || ""}|${lite ? "lite" : ""}`}
        channel={channel}
        lite={lite}
        onLite={onLite}
        boost={boost}
        onBoost={onBoost}
        startAt={!isVod ? 0 : switchAt.current?.id === channel.id ? switchAt.current.at : resumeAt(channel)}
        onProgress={(p, dur) => {
          saveProgress(channel, p, dur);
          setRemaining(dur - p);
        }}
        onEnded={() => {
          saveProgress(channel, Number.MAX_SAFE_INTEGER, 1);
          if (!next) {
            setEnded(true);
            onFinished?.();
          }
          // Terminou: a contagem dos creditos continua mesmo com o video parado; sem ela, 5 s.
          if (next && !cancelled.current) {
            autoCount.current = false;
            setCountdown((c) => c ?? 5);
          }
        }}
        className="relative h-full w-full flex-1 overflow-hidden bg-black"
        fill={fill}
      >
        <div
          className="absolute inset-0"
          style={touch ? { touchAction: "pan-x pan-y" } : undefined}
          onTouchStart={touch ? onTouchStart : undefined}
          onTouchMove={touch ? onTouchMove : undefined}
          onClick={onSurface} onDoubleClick={() => tap.current.type === "mouse" && toggleFullscreen()} />
      </VideoPlayer>

      {/* Barra de cima: voltar, titulo, reforco de volume, transmitir e favorito. */}
      <div
        className={cn(
          "pointer-events-none absolute inset-x-0 top-0 bg-gradient-to-b from-black/80 to-transparent pb-10 pl-[max(12px,env(safe-area-inset-left))] pr-[max(12px,env(safe-area-inset-right))] pt-[max(12px,env(safe-area-inset-top))] transition-opacity",
          shown ? "opacity-100" : "opacity-0",
        )}
      >
        <div className={cn("flex items-center gap-2", shown && "pointer-events-auto")}>
          <button onClick={close} className="grid h-10 w-10 place-items-center rounded-full bg-white/10 hover:bg-white/20" aria-label="Voltar">
            <ArrowLeft className="h-5 w-5" />
          </button>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold sm:text-base">{channel.name}</div>
            {channel.group && <div className="truncate text-xs text-white/70">{channel.group}</div>}
          </div>
          <button
            onClick={toggleBoost}
            className={cn(
              "flex h-10 items-center gap-1 rounded-full px-3 text-xs font-bold",
              boost ? (boostState === "unavailable" ? "bg-white/25 text-white/70" : "bg-brand text-white") : "bg-white/10 hover:bg-white/20",
            )}
            aria-label="Reforço de volume"
            aria-pressed={boost}
            title="Reforço de volume"
          >
            <Volume2 className="h-5 w-5" />
            <span>{boost ? "+ ligado" : "+"}</span>
          </button>
          {onCast && (
            <button onClick={onCast} className="grid h-10 w-10 place-items-center rounded-full bg-white/10 hover:bg-white/20" aria-label="Tocar em outro aparelho" title="Tocar em outro aparelho">
              <Cast className="h-5 w-5" />
            </button>
          )}
          <button onClick={onFavorite} className="grid h-10 w-10 place-items-center rounded-full bg-white/10 hover:bg-white/20" aria-label="Favorito">
            <Heart className={cn("h-5 w-5", favorite && "fill-red-500 text-red-500")} />
          </button>
        </div>
        {info && shown && <div className="pointer-events-auto mt-2 max-w-xl">{info}</div>}
      </div>

      {notice && (
        <div className="pointer-events-none absolute left-1/2 top-[max(64px,calc(env(safe-area-inset-top)+52px))] z-10 -translate-x-1/2 whitespace-nowrap rounded-full bg-black/75 px-4 py-2 text-sm font-semibold ring-1 ring-white/20">
          {notice}
        </div>
      )}

      {/* Celular: controles grandes no meio da tela. */}
      {touch && (
        <div
          className={cn(
            "pointer-events-none absolute inset-x-0 top-1/2 flex -translate-y-1/2 items-center justify-center gap-5 transition-opacity sm:gap-8",
            shown ? "opacity-100" : "opacity-0",
          )}
        >
          <div className={cn("flex items-center gap-5 sm:gap-8", shown && "pointer-events-auto")}>
            {center.prev}
            {center.back}
            {playBtn(true)}
            {center.fwd}
            {center.next}
          </div>
        </div>
      )}

      {/* Barra de baixo: tempo e controles. */}
      <div
        className={cn(
          "pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/60 to-transparent pb-[max(12px,env(safe-area-inset-bottom))] pl-[max(12px,env(safe-area-inset-left))] pr-[max(12px,env(safe-area-inset-right))] pt-16 transition-opacity sm:pl-[max(20px,env(safe-area-inset-left))] sm:pr-[max(20px,env(safe-area-inset-right))]",
          tv && "px-10 pb-8",
          shown ? "opacity-100" : "opacity-0",
        )}
      >
        <div className={cn("space-y-2", shown && "pointer-events-auto")}>
          {isVod ? (
            <div className="flex items-center gap-3">
              <span className="w-16 shrink-0 text-right text-xs tabular-nums sm:text-sm">{clock(pos)}</span>
              <div className="relative flex h-6 flex-1 items-center">
                <div className="pointer-events-none absolute inset-x-0 h-1.5 overflow-hidden rounded-full bg-white/25">
                  <div className="h-full rounded-full bg-brand" style={{ width: `${st.dur ? (pos / st.dur) * 100 : 0}%` }} />
                </div>
                <input
                  ref={seekRef}
                  type="range"
                  min={0}
                  max={st.dur || 1}
                  step={1}
                  value={Math.min(pos, st.dur || 1)}
                  disabled={!canSeek}
                  onChange={(e) => scrubTo(Number(e.target.value), 300)}
                  onPointerUp={() => scrub !== null && scrubTo(scrub, 0)}
                  aria-label="Barra de tempo"
                  aria-valuetext={`${clock(pos)} de ${clock(st.dur)}`}
                  className="seek-range relative h-6 w-full cursor-pointer appearance-none bg-transparent"
                  style={{ ["--seek" as string]: `${st.dur ? (pos / st.dur) * 100 : 0}%` }}
                />
              </div>
              <span className="w-16 shrink-0 text-xs tabular-nums text-white/70 sm:text-sm">{st.dur ? `-${clock(st.dur - pos)}` : "--:--"}</span>
            </div>
          ) : null}
          <div className="flex items-center gap-1.5 sm:gap-2">
            {!touch && (
              <>
                {bar.prev}
                {bar.back}
                {playBtn()}
                {bar.fwd}
                {bar.next}
              </>
            )}
            {!isVod && (
              <span className="ml-1 flex items-center gap-2 rounded-md bg-red-600 px-2.5 py-1 text-xs font-bold uppercase tracking-wider sm:text-sm">
                <span className="h-2 w-2 animate-pulse rounded-full bg-white" /> Ao vivo
              </span>
            )}
            {isVod && (
              <CtlButton onClick={restart} label="Recomeçar do início" wide={tv || !touch}>
                <ListRestart className="h-5 w-5" />
                {(tv || !touch) && <span className="hidden text-sm font-semibold md:inline">Recomeçar</span>}
              </CtlButton>
            )}
            <div className="flex-1" />
            {playlist && playlist.length > 1 && onPick && (
              <CtlButton onClick={() => setPanel("list")} label={listLabel} wide>
                <ListVideo className="h-5 w-5" />
                <span className="text-sm font-semibold">{channel.kind === "series" ? "EPs" : listLabel}</span>
              </CtlButton>
            )}
            {!tv && (
              <CtlButton onClick={() => changeFill(!fill)} label={fill ? "Mostrar o vídeo inteiro" : "Preencher a tela"} wide>
                {fill ? <Shrink className="h-5 w-5" /> : <Expand className="h-5 w-5" />}
                <span className="text-sm font-semibold">{fill ? "Ajustar" : "Preencher"}</span>
              </CtlButton>
            )}
            <CtlButton onClick={() => setPanel("tracks")} label="Configurações">
              <Settings className="h-5 w-5" />
            </CtlButton>
            {!tv && !touch && (
              <div className="flex items-center">
                <CtlButton onClick={toggleMute} label={st.muted ? "Ativar som" : "Tirar o som"}>
                  {st.muted || st.volume === 0 ? <VolumeX className="h-5 w-5" /> : st.volume < 0.5 ? <Volume1 className="h-5 w-5" /> : <Volume2 className="h-5 w-5" />}
                </CtlButton>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={st.muted ? 0 : st.volume}
                  onChange={(e) => {
                    const v = video();
                    if (!v) return;
                    v.volume = Number(e.target.value);
                    v.muted = v.volume === 0;
                  }}
                  aria-label="Volume"
                  className="vol-range ml-1 hidden h-6 w-20 cursor-pointer appearance-none bg-transparent sm:block"
                  style={{ ["--seek" as string]: `${(st.muted ? 0 : st.volume) * 100}%` }}
                />
              </div>
            )}
            {!tv && canFullscreen() && (
              <CtlButton onClick={toggleFullscreen} label={fs ? "Sair da tela cheia" : "Tela cheia"}>
                {fs ? <Minimize className="h-5 w-5" /> : <Maximize className="h-5 w-5" />}
              </CtlButton>
            )}
          </div>
          {tv && (
            <div className="text-sm text-white/60">
              OK pausa/continua{isVod ? " · ◀ ▶ 10 s" : ""} · ▼ controles{isVod ? " (na barra de tempo, ◀ ▶ escolhem o ponto)" : ""} · CH+/CH− {vodLabel} · Voltar sai
            </div>
          )}
        </div>
      </div>

      {showIntro && !showNext && (
        <div className="absolute bottom-[9.5rem] right-4 z-10 flex flex-col items-end gap-2">
          {introCount !== null && (
            <div className="rounded-full bg-black/70 px-3 py-1 text-sm font-semibold tabular-nums text-white ring-1 ring-white/20">
              Pulando intro em {introCount}s
            </div>
          )}
          <button
            ref={introRef}
            onClick={(e) => {
              e.stopPropagation();
              if (introCount !== null) {
                setIntroCount(null);
                setIntroCancelled(true);
                say("Pulo automático cancelado");
              } else skipIntro();
            }}
            className="flex items-center gap-2 rounded-full bg-white px-5 py-3 text-sm font-bold text-black shadow-lg ring-white/60 hover:bg-white/90 focus:ring-4"
          >
            {introCount !== null ? (
              <>
                <X className="h-4 w-4" />
                Cancelar
              </>
            ) : (
              <>
                <ChevronsRight className="h-4 w-4" />
                Pular intro
              </>
            )}
          </button>
        </div>
      )}

      {showNext && next && (
        <div className="absolute bottom-[9.5rem] right-4 z-10 flex flex-col items-end gap-2">
          {seasonNote && (
            <div className="rounded-full bg-black/70 px-3 py-1 text-sm font-semibold text-white ring-1 ring-white/20">{seasonNote}</div>
          )}
          <div className="flex items-center gap-2">
          {countdown !== null && (
            <button
              onClick={() => {
                cancelled.current = true;
                autoCount.current = false;
                setCountdown(null);
              }}
              className="grid h-11 w-11 place-items-center rounded-full bg-black/60 ring-1 ring-white/20" aria-label="Cancelar">
              <X className="h-5 w-5" />
            </button>
          )}
          <button
            ref={nextRef}
            onClick={() => onNext(next)}
            className="flex items-center gap-2 rounded-full bg-white px-5 py-3 text-sm font-bold text-black shadow-lg hover:bg-white/90"
          >
            <SkipForward className="h-4 w-4" />
            {countdown !== null ? `Próximo episódio em ${countdown}s` : "Próximo episódio"}
          </button>
          </div>
        </div>
      )}

      {showQueue && upNext && (
        <div className="absolute bottom-[9.5rem] right-4 z-10 flex max-w-[calc(100%-2rem)] items-center gap-3 rounded-2xl bg-black/80 p-3 pr-4 shadow-lg ring-1 ring-white/20 backdrop-blur">
          {upNext.logo ? (
            <img src={upNext.logo} alt="" className="h-20 w-14 shrink-0 rounded-lg object-cover" onError={(e) => (e.currentTarget.style.display = "none")} />
          ) : null}
          <div className="min-w-0">
            <div className="text-xs font-semibold uppercase tracking-wide text-white/60">Próximo da sua fila</div>
            <div className="line-clamp-2 max-w-[16rem] text-sm font-bold">{upNext.name}</div>
            <div className="mt-2 flex items-center gap-2">
              <button
                ref={queueRef}
                onClick={() => onUpNext!(upNext)}
                className="flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-bold text-black hover:bg-white/90"
              >
                <Play className="h-4 w-4 fill-current" /> Começar agora
              </button>
              <button onClick={() => setQueueDismissed(true)} className="rounded-full px-3 py-2 text-sm font-semibold text-white/80 ring-1 ring-white/25 hover:bg-white/10">
                Agora não
              </button>
            </div>
          </div>
        </div>
      )}

      {panel === "list" && playlist && (
        <ListPanel title={listLabel} items={playlist} currentId={channel.id} series={channel.kind === "series"} onPick={pick} onClose={() => setPanel(null)} />
      )}
      {panel === "tracks" && (
        <TracksPanel
          tracks={tracks}
          saver={canSave ? saver : undefined}
          onSaver={changeSaver}
          versions={versions}
          current={channel.tag ?? versions?.[0]?.tag}
          sources={channel.more?.length && onSource ? sourceLabels(channel) : null}
          onSource={(n) => {
            const v = video();
            if (v && isVod && v.duration > 0) {
              saveProgress(channel, v.currentTime, v.duration);
              switchAt.current = { id: channel.id, at: v.currentTime };
            }
            setPanel(null);
            onSource?.(n);
            say(`Tocando pela ${sourceLabels(channel)[n]}`);
          }}
          onVersion={(ver) => {
            const v = video();
            if (v && isVod && v.duration > 0) {
              saveProgress(channel, v.currentTime, v.duration);
              switchAt.current = { id: channel.id, at: v.currentTime };
            }
            setPanel(null);
            onVersion?.(ver);
            say(`Versão ${ver.label}: fica escolhida para os próximos títulos`);
          }}
          onAudio={(id) => {
            const v = video();
            if (v) setAudioTrack(v, id);
            setTracks((t) => ({ ...t, audio: t.audio.map((a) => ({ ...a, active: a.id === id })) }));
          }}
          onText={(id) => {
            const v = video();
            if (v) setTextTrack(v, id);
            setTracks((t) => ({ ...t, text: t.text.map((a) => ({ ...a, active: a.id === id })) }));
          }}
          onClose={() => setPanel(null)}
        />
      )}
      {children}
    </div>
  );
}

function CtlButton({
  onClick,
  label,
  className,
  wide,
  btnRef,
  children,
}: {
  onClick: () => void;
  label: string;
  className?: string;
  wide?: boolean;
  btnRef?: React.Ref<HTMLButtonElement>;
  children: ReactNode;
}) {
  return (
    <button
      ref={btnRef}
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      aria-label={label}
      title={label}
      className={cn(
        "flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-full bg-white/10 hover:bg-white/20",
        wide ? "px-3" : "w-10",
        className,
      )}
    >
      {children}
    </button>
  );
}

/** Seta circular com "10" no meio (voltar/avancar 10 s). */
function TenIcon({ icon: Icon, className }: { icon: typeof RotateCw; className?: string }) {
  return (
    <span className="relative grid place-items-center">
      <Icon className={className} />
      <span className="absolute text-[9px] font-bold leading-none">10</span>
    </span>
  );
}

/** Janela lateral dentro do player (fica visivel em tela cheia e prende o controle remoto). */
export function SidePanel({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="absolute inset-0 z-20 flex justify-end bg-black/50" onClick={onClose}>
      <div
        role="dialog"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-[min(26rem,92vw)] flex-col bg-neutral-950/95 pt-[max(12px,env(safe-area-inset-top))] shadow-2xl ring-1 ring-white/10"
      >
        <div className="flex items-center gap-2 px-4 pb-2">
          <div className="flex-1 text-base font-bold">{title}</div>
          <button onClick={onClose} className="grid h-10 w-10 place-items-center rounded-full bg-white/10 hover:bg-white/20" aria-label="Fechar">
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-[max(12px,env(safe-area-inset-bottom))]">{children}</div>
      </div>
    </div>
  );
}

/** Episodios da serie (por temporada) ou canais da lista, para trocar sem sair do player. */
export function ListPanel({
  title,
  items,
  currentId,
  series,
  onPick,
  onClose,
}: {
  title: string;
  items: Ep[];
  currentId: string;
  series: boolean;
  onPick: (c: Channel) => void;
  onClose: () => void;
}) {
  const seasons = useMemo(() => (series ? [...new Set(items.map((e) => e.season ?? 0))].sort((a, b) => a - b) : []), [items, series]);
  const [season, setSeason] = useState(() => items.find((e) => e.id === currentId)?.season ?? seasons[0] ?? 0);
  const list = useMemo(() => {
    if (series && seasons.length > 1) return items.filter((e) => (e.season ?? 0) === season);
    // Listas de canais muito grandes: mostra os vizinhos do canal atual.
    if (items.length <= 400) return items;
    const i = Math.max(0, items.findIndex((e) => e.id === currentId));
    return items.slice(Math.max(0, i - 150), i + 250);
  }, [items, series, seasons, season, currentId]);
  const currentRef = useRef<HTMLButtonElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = currentRef.current ?? boxRef.current?.querySelector<HTMLButtonElement>("button[data-item]");
    el?.scrollIntoView({ block: "center" });
    if (tvNavigationOn()) el?.focus({ preventScroll: true });
  }, []);

  return (
    <SidePanel title={title} onClose={onClose}>
      <div ref={boxRef}>
        {series && seasons.length > 1 && (
          <div className="scrollbar-none mb-2 flex gap-2 overflow-x-auto px-2 pb-1" role="tablist" aria-label="Temporadas">
            {seasons.map((n) => (
              <button
                key={n}
                role="tab"
                aria-selected={season === n}
                onClick={() => setSeason(n)}
                className={cn("shrink-0 rounded-full px-4 py-2 text-sm font-semibold", season === n ? "bg-white text-black" : "bg-white/10 text-white/80 hover:bg-white/20")}
              >
                Temporada {n}
              </button>
            ))}
          </div>
        )}
        <ul className="space-y-1">
          {list.map((e) => {
            const playing = e.id === currentId;
            const f = series ? fraction(e) : 0;
            return (
              <li key={e.id}>
                <button
                  ref={playing ? currentRef : undefined}
                  data-item
                  onClick={() => (playing ? onClose() : onPick(e))}
                  className={cn("flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left", playing ? "bg-white/15" : "hover:bg-white/10")}
                >
                  {series ? (
                    <span className="grid h-9 w-11 shrink-0 place-items-center rounded-md bg-white/10 text-xs font-bold tabular-nums">E{e.episode ?? "?"}</span>
                  ) : e.logo ? (
                    <img src={e.logo} alt="" loading="lazy" className="h-9 w-11 shrink-0 rounded-md bg-white/5 object-contain" />
                  ) : (
                    <span className="h-9 w-11 shrink-0 rounded-md bg-white/10" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold">{e.name}</span>
                    {series && (f > 0 || playing) && (
                      <span className="mt-1 block h-1 overflow-hidden rounded-full bg-white/15">
                        <span className="block h-full bg-brand" style={{ width: `${Math.min(1, f) * 100}%` }} />
                      </span>
                    )}
                  </span>
                  {playing ? (
                    <span className="shrink-0 rounded bg-brand px-1.5 py-0.5 text-[10px] font-bold uppercase">Tocando</span>
                  ) : series && f >= WATCHED_AT ? (
                    <span className="shrink-0 text-[10px] font-bold uppercase text-white/50">Visto</span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </SidePanel>
  );
}

export function TracksPanel({
  tracks,
  saver,
  onSaver,
  versions,
  current,
  onVersion,
  sources,
  onSource,
  onAudio,
  onText,
  onClose,
}: {
  /** subs: legendas de dentro do arquivo (lib/subs.ts): "loading", "none", "image" ou "error". */
  tracks: { audio: Track[]; text: Track[]; subs?: string };
  /** Versoes do titulo (dublado, legendado, 4K...), quando tem mais de uma. */
  versions?: Version[] | null;
  current?: string;
  onVersion?: (v: Version) => void;
  /** Listas que tem o titulo (a atual primeiro), quando tem mais de uma. */
  sources?: string[] | null;
  onSource?: (n: number) => void;
  onAudio: (id: number) => void;
  onText: (id: number) => void;
  onClose: () => void;
  /** Economizar dados (so filme/episodio com servidor de video). */
  saver?: SaverMode;
  onSaver?: (m: SaverMode) => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (tvNavigationOn()) boxRef.current?.querySelector<HTMLButtonElement>("button[aria-pressed='true']")?.focus({ preventScroll: true });
  }, []);
  const row = (t: Track, onClick: () => void) => (
    <button
      key={t.id}
      aria-pressed={t.active}
      onClick={onClick}
      className={cn("flex w-full items-center rounded-lg px-3 py-2.5 text-left text-sm font-semibold", t.active ? "bg-white text-black" : "text-white/80 hover:bg-white/10")}
    >
      {t.label}
    </button>
  );
  return (
    <SidePanel title="Configurações" onClose={onClose}>
      <div ref={boxRef} className="space-y-4 px-2">
        {versions && onVersion && (
          <div className="space-y-1">
            <div className="px-1 text-xs font-semibold uppercase tracking-wider text-white/50">Versão</div>
            {versions.map((v, n) => row({ id: n, label: v.label, active: v.tag === current }, () => v.tag !== current && onVersion(v)))}
          </div>
        )}
        {sources && sources.length > 1 && onSource && (
          <div className="space-y-1">
            <div className="px-1 text-xs font-semibold uppercase tracking-wider text-white/50">Lista</div>
            {sources.map((l, n) => row({ id: 100 + n, label: l, active: n === 0 }, () => n > 0 && onSource(n)))}
          </div>
        )}
        {saver && onSaver && (
          <div className="space-y-1">
            <div className="px-1 text-xs font-semibold uppercase tracking-wider text-white/50">Economizar dados</div>
            {row({ id: 200, label: "Desligado (qualidade original)", active: saver === "off" }, () => saver !== "off" && onSaver("off"))}
            {row({ id: 201, label: "Ligado (até 720p)", active: saver === "on" }, () => saver !== "on" && onSaver("on"))}
            {(MOBILE_KNOWN || saver === "mobile") && row({ id: 202, label: "Só nos dados móveis (4G/5G)", active: saver === "mobile" }, () => saver !== "mobile" && onSaver("mobile"))}
            <p className="px-3 py-1 text-xs leading-relaxed text-white/55">
              O servidor converte o vídeo para até 720p: gasta cerca de um terço dos dados. Pular para outro ponto demora uns segundos a mais.
              {saver === "mobile" && (onMobileData() ? " Agora: dados móveis, economizando." : " Agora: Wi-Fi, qualidade original.")}
            </p>
          </div>
        )}
        {/* Sempre aparece: com uma faixa so (ou nenhuma informada), mostra a unica que existe. */}
        <div className="space-y-1">
          <div className="px-1 text-xs font-semibold uppercase tracking-wider text-white/50">Áudio</div>
          {tracks.audio.length ? tracks.audio.map((t) => row(t, () => onAudio(t.id))) : row({ id: 0, label: "Padrão", active: true }, () => {})}
        </div>
        <div className="space-y-1">
          <div className="px-1 text-xs font-semibold uppercase tracking-wider text-white/50">Legendas</div>
          {row({ id: -1, label: "Desligadas", active: !tracks.text.some((t) => t.active) }, () => onText(-1))}
          {tracks.text.map((t) => row(t, () => onText(t.id)))}
          {!tracks.text.length && tracks.subs && SUBS_NOTE[tracks.subs] && <p className="px-3 py-1 text-xs leading-relaxed text-white/55">{SUBS_NOTE[tracks.subs]}</p>}
        </div>
      </div>
    </SidePanel>
  );
}

/** O aparelho informa se esta no Wi-Fi ou nos dados moveis (Android); no iPhone/PC nao da para saber. */
const MOBILE_KNOWN = typeof navigator !== "undefined" && typeof (navigator as Navigator & { connection?: { type?: string } }).connection?.type === "string";

/** Situacao das legendas de dentro do arquivo, quando nenhuma aparece na lista. */
const SUBS_NOTE: Record<string, string> = {
  loading: "Procurando legendas dentro do arquivo...",
  none: "O arquivo deste vídeo não traz legenda. Se ele diz legendado, a legenda não veio do fornecedor.",
  image: "O arquivo traz legenda só em imagem (formato de DVD/Blu-ray), que o navegador não mostra.",
  error: "Não foi possível ler as legendas do arquivo agora.",
};
