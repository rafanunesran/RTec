import { useEffect, useRef, useState, type MutableRefObject } from "react";
import type { HlsVideo } from "@/components/VideoPlayer";
import { cn } from "@/lib/utils";

/**
 * Miniatura da cena na barra de tempo (filmes e series).
 *
 * Enquanto o usuario escolhe o ponto, um segundo <video> (sem som, na menor qualidade) abre o mesmo link,
 * pula para o tempo escolhido e aparece dentro da caixa em cima da barra. Copiar o quadro para um canvas
 * saia preto em varios aparelhos (Android/TV), entao o canvas so cobre o 1 segundo depois de soltar,
 * quando o video da miniatura ja foi fechado. Comeca a abrir ja ao tocar na barra (warm).
 *
 * Para nao gastar conexao com o fornecedor (muitos aceitam so 1 por linha):
 * - o video da miniatura so existe enquanto a barra esta sendo mexida e e desligado ANTES do video
 *   principal pular (stopRef), assim os dois nao ficam abertos juntos na hora do pulo;
 * - se a miniatura falhar (fornecedor recusou), nao tenta de novo para este video;
 * - se o video principal quebrar enquanto a miniatura esta aberta, a miniatura fica desligada neste aparelho.
 * Depois de soltar, o ultimo quadro fica 1 segundo na tela e some.
 */

const OFF_KEY = "rtec:seek-preview-off";
const previewOff = () => {
  try {
    return localStorage.getItem(OFF_KEY) === "1";
  } catch {
    return false;
  }
};
const turnOff = () => {
  try {
    localStorage.setItem(OFF_KEY, "1");
  } catch {
    /* sem armazenamento: so nesta vez */
  }
};

const failed = new Map<string, string>(); // links em que a miniatura nao abriu (nesta sessao) e o motivo
const REFUSED = "O servidor não liberou a prévia";

type Session = {
  src: string;
  el: HTMLVideoElement;
  stop: () => void;
  /** HLS: para de baixar mas deixa o quadro na tela (para o 1 segundo depois de soltar). */
  quiet?: () => void;
  /** HLS: comeca a baixar ja no ponto escolhido (nao perde tempo com o inicio do video). */
  begin?: (t: number) => void;
};
export type PreviewControl = { stop: () => void; warm: () => void };

type FrameVideo = HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };

export default function SeekPreview({
  time,
  dur,
  video,
  label,
  tv,
  stopRef,
}: {
  /** Tempo sendo escolhido (null = ninguem mexendo na barra). */
  time: number | null;
  dur: number;
  video: () => HTMLVideoElement | null;
  /** Texto do tempo (ex.: 1:02:10). */
  label: (t: number) => string;
  tv: boolean;
  /** O player chama antes de pular o video principal: fecha a conexao da miniatura. */
  stopRef: MutableRefObject<PreviewControl | null>;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const holderRef = useRef<HTMLDivElement>(null);
  const liveRef = useRef<HTMLDivElement>(null); // onde fica o video da miniatura
  const opening = useRef<Promise<Session | null> | null>(null);
  const session = useRef<Session | null>(null);
  const want = useRef<number | null>(null); // tempo que a miniatura deve mostrar
  const seekTimer = useRef<ReturnType<typeof setTimeout>>();
  const [shownAt, setShownAt] = useState<number | null>(null); // tempo exibido (fica 1 s depois de soltar)
  const [hasFrame, setHasFrame] = useState(false); // canvas tem um quadro (para depois de soltar)
  const [live, setLive] = useState(false); // video da miniatura mostrando o quadro do ponto escolhido
  const [busy, setBusy] = useState(false);
  const [disabled, setDisabled] = useState(previewOff);
  const [problem, setProblem] = useState<string | null>(null); // por que a cena nao aparece
  const [slow, setSlow] = useState(false); // carregando ha mais de 3 s
  const slowTimer = useRef<ReturnType<typeof setTimeout>>();
  const problemRef = useRef<string | null>(null);
  problemRef.current = problem;
  const hideTimer = useRef<ReturnType<typeof setTimeout>>();
  const lingering = useRef<Session | null>(null); // HLS parado, so mostrando o ultimo quadro
  const liveRef2 = useRef(false);
  liveRef2.current = live;
  const framed = useRef(false); // canvas recebeu um quadro de verdade

  const drop = () => {
    lingering.current?.stop();
    lingering.current = null;
  };

  const stop = () => {
    clearTimeout(seekTimer.current);
    const s = session.current;
    session.current = null;
    opening.current = null;
    drop();
    if (s?.quiet && liveRef2.current) {
      // HLS: corta a rede ja, mas o proprio video continua mostrando o quadro por 1 segundo.
      s.quiet();
      lingering.current = s;
    } else {
      if (s) {
        draw(s.el); // guarda o ultimo quadro para o 1 segundo depois de soltar
        s.stop();
      }
      setLive(false);
    }
    setBusy(false);
  };
  /** Abre o video da miniatura antes de mexer (ao tocar na barra), para o primeiro quadro chegar mais rapido. */
  const warm = () => {
    if (disabled || session.current || opening.current) return;
    opening.current = open().then((s) => {
      if (opening.current === null) {
        s?.stop(); // ja soltou
        return null;
      }
      session.current = s;
      return s;
    });
  };
  stopRef.current = { stop, warm };

  /** Copia o quadro atual do video da miniatura para o canvas. */
  const draw = (el: HTMLVideoElement) => {
    const c = canvasRef.current;
    if (!c || !el.videoWidth) return;
    const w = c.width;
    const h = Math.round((w * el.videoHeight) / el.videoWidth) || Math.round((w * 9) / 16);
    if (c.height !== h) c.height = h;
    try {
      const ctx = c.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(el, 0, 0, w, h);
      // Quando da para ler (mesmo dominio/CORS), confere se o quadro nao saiu todo preto.
      try {
        const px = ctx.getImageData(0, 0, w, h).data;
        let sum = 0;
        for (let i = 0; i < px.length; i += 4 * 97) sum += px[i] + px[i + 1] + px[i + 2];
        if (sum < 30) return;
      } catch {
        /* sem CORS: nao da para conferir */
      }
      framed.current = true;
      setHasFrame(true);
    } catch {
      /* quadro ainda indisponivel */
    }
  };

  const seekPreview = (el: HTMLVideoElement) => {
    const t = want.current;
    if (t === null) return;
    const s = session.current;
    if (s?.begin && s.el === el) {
      s.begin(t);
      setBusy(true);
      return;
    }
    if (el.readyState < 1) return;
    if (Math.abs(el.currentTime - t) < 0.5 && el.readyState >= 2) {
      setLive(true);
      setBusy(false);
      return;
    }
    setBusy(true);
    try {
      el.currentTime = Math.max(0, Math.min((el.duration || dur) - 1, t));
    } catch {
      /* ainda sem duracao */
    }
  };

  /** Abre o video da miniatura com o mesmo link do principal. */
  const open = async (): Promise<Session | null> => {
    const main = video();
    const holder = liveRef.current;
    if (!main || !holder) return null;
    const hls = (main as HlsVideo).hls;
    const src = hls?.url || (main.currentSrc && !main.currentSrc.startsWith("blob:") ? main.currentSrc : "");
    if (!src) {
      setProblem("Prévia indisponível neste vídeo");
      return null;
    }
    if (failed.has(src)) {
      setProblem(failed.get(src)!);
      return null;
    }
    const el = document.createElement("video");
    if (main.crossOrigin) el.crossOrigin = main.crossOrigin; // mesmo modo do principal (permite conferir o quadro)
    el.muted = true;
    el.playsInline = true;
    el.preload = "auto";
    el.setAttribute("playsinline", "");
    el.setAttribute("aria-hidden", "true");
    el.style.cssText = "position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none;background:#000";
    holder.appendChild(el);

    let alive = true;
    let destroyHls: (() => void) | null = null;
    const ready = () => {
      if (!alive) return;
      // Mexeu de novo enquanto carregava: vai para o ponto novo.
      if (want.current !== null && Math.abs(el.currentTime - want.current) > 1) {
        seekPreview(el);
        return;
      }
      if (!el.videoWidth) {
        // Carregou mas nao veio imagem: o aparelho nao decodifica um 2o video ao mesmo tempo.
        fail("Este aparelho não mostra a prévia");
        return;
      }
      setLive(true);
      setBusy(false);
    };
    // So mostra quando o quadro foi mesmo desenhado (evita a caixa preta enquanto decodifica).
    const onSeeked = () => {
      const fv = el as FrameVideo;
      if (fv.requestVideoFrameCallback) {
        let done = false;
        fv.requestVideoFrameCallback(() => {
          done = true;
          ready();
        });
        setTimeout(() => !done && ready(), 400); // alguns navegadores nao avisam quadro de video parado
      } else ready();
    };
    const onMeta = () => alive && seekPreview(el);
    const fail = (why: string) => {
      if (!alive) return;
      failed.set(src, why);
      setProblem(why);
      stop();
    };
    const onErr = () => {
      const code = el.error?.code; // 3/4 = formato que o aparelho nao abre
      fail(code === 3 || code === 4 ? "Este aparelho não mostra a prévia" : REFUSED);
    };
    // Video principal quebrou com a miniatura aberta: o fornecedor provavelmente so aceita 1 conexao.
    const onMainError = () => {
      turnOff();
      setDisabled(true);
      stop();
    };
    el.addEventListener("seeked", onSeeked);
    el.addEventListener("loadedmetadata", onMeta);
    el.addEventListener("loadeddata", onSeeked);
    el.addEventListener("error", onErr);
    main.addEventListener("error", onMainError);

    const s: Session = {
      src,
      el,
      stop: () => {
        alive = false;
        main.removeEventListener("error", onMainError);
        destroyHls?.();
        el.removeAttribute("src");
        try {
          el.load(); // fecha a conexao
        } catch {
          /* ignora */
        }
        el.remove();
      },
    };

    if (hls) {
      const { default: Hls } = await import("hls.js");
      if (!alive) return null;
      const p = new Hls({
        enableWorker: false,
        autoStartLoad: false,
        startLevel: 0, // a menor qualidade basta para a miniatura
        capLevelToPlayerSize: true,
        maxBufferLength: 2,
        maxMaxBufferLength: 4,
        backBufferLength: 0,
        startFragPrefetch: false,
      });
      let parsed = false;
      const begin = (t: number) => {
        if (!alive || !parsed || !s.begin) return;
        s.begin = undefined; // a partir daqui os pulos sao pelo currentTime
        p.startLoad(t);
        el.currentTime = t;
      };
      s.begin = begin;
      p.on(Hls.Events.MANIFEST_PARSED, () => {
        parsed = true;
        if (want.current !== null) begin(want.current);
      });
      p.on(Hls.Events.ERROR, (_e, d) => d.fatal && fail(d.type === Hls.ErrorTypes.MEDIA_ERROR ? "Este aparelho não mostra a prévia" : REFUSED));
      p.loadSource(src);
      p.attachMedia(el);
      destroyHls = () => p.destroy();
      s.quiet = () => {
        alive = false;
        main.removeEventListener("error", onMainError);
        p.stopLoad();
      };
    } else {
      el.src = src;
    }
    return s;
  };

  // Usuario mexendo na barra.
  useEffect(() => {
    if (time === null) {
      // Soltou: fecha a conexao ja e deixa o ultimo quadro 1 segundo.
      stop();
      clearTimeout(hideTimer.current);
      if (!liveRef2.current && !framed.current && !problemRef.current && !disabled) {
        // O quadro nao chegou a tempo: some ja em vez de deixar uma caixa preta.
        setShownAt(null);
        return;
      }
      hideTimer.current = setTimeout(() => {
        drop();
        setLive(false);
        setShownAt(null);
        setHasFrame(false);
        setProblem(null);
        framed.current = false;
      }, 1000);
      return;
    }
    clearTimeout(hideTimer.current);
    if (lingering.current) {
      drop();
      setLive(false);
    }
    setShownAt(time);
    want.current = time;
    if (disabled) return;
    // Espera parar um instante antes de buscar o quadro (no controle da TV cada toque anda 10 s).
    clearTimeout(seekTimer.current);
    seekTimer.current = setTimeout(
      async () => {
        if (want.current === null) return;
        if (!session.current) {
          setBusy(true);
          if (!opening.current) warm();
          const s = await opening.current;
          if (want.current === null || !s) {
            if (!s) setBusy(false);
            return;
          }
        }
        if (session.current) seekPreview(session.current.el);
      },
      tv ? 150 : 120,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [time, disabled]);

  // Fechou o player no meio: desliga tudo.
  useEffect(
    () => () => {
      clearTimeout(hideTimer.current);
      stop();
      drop();
      stopRef.current = null;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    clearTimeout(slowTimer.current);
    setSlow(false);
    if (busy) slowTimer.current = setTimeout(() => setSlow(true), 3000);
    return () => clearTimeout(slowTimer.current);
  }, [busy]);

  const why = disabled ? "Prévia desligada neste aparelho" : problem;
  const at = shownAt;
  const pct = at !== null && dur > 0 ? Math.max(0, Math.min(100, (at / dur) * 100)) : 0;
  const width = why ? (tv ? 300 : 200) : tv ? 320 : 176;
  return (
    <div ref={holderRef} className="pointer-events-none absolute inset-x-0 bottom-full" aria-hidden="true">
      <div
        className={cn(
          "absolute bottom-3 overflow-hidden rounded-lg border-2 border-white/80 bg-black shadow-2xl transition-opacity duration-200",
          at === null ? "opacity-0" : "opacity-100",
        )}
        style={{
          width,
          // Centraliza no ponto escolhido sem sair pelas bordas da barra.
          left: `clamp(0px, calc(${pct}% - ${width / 2}px), calc(100% - ${width}px))`,
        }}
      >
        {why ? (
          // Sem imagem: so o tempo e o motivo (nada de caixa preta).
          <div className={cn("px-3 py-1.5 text-center", tv ? "text-base" : "text-xs")}>
            <div className={cn("font-semibold tabular-nums", tv ? "text-lg" : "text-sm")}>{at !== null ? label(at) : ""}</div>
            <div className="text-white/70">{why}</div>
          </div>
        ) : null}
        <div className={cn("relative w-full", why && "hidden")} style={{ aspectRatio: "16 / 9" }}>
          {/* Quadro guardado: aparece depois de soltar (video da miniatura ja fechado). */}
          <canvas
            ref={canvasRef}
            width={tv ? 320 : 240}
            height={tv ? 180 : 135}
            data-testid="seek-preview"
            className={cn("absolute inset-0 h-full w-full object-contain", !live && hasFrame ? "opacity-100" : "opacity-0")}
          />
          <div ref={liveRef} className={cn("absolute inset-0", live ? "opacity-100" : "opacity-0")} />
          {busy && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-1">
              <span className="h-6 w-6 animate-spin rounded-full border-2 border-white/30 border-t-white" />
              {slow && !live && <span className={cn("text-white/70", tv ? "text-sm" : "text-[11px]")}>Carregando a cena…</span>}
            </div>
          )}
          <span
            className={cn(
              "absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 to-transparent pb-1 pt-4 text-center font-semibold tabular-nums",
              tv ? "text-lg" : "text-sm",
            )}
          >
            {at !== null ? label(at) : ""}
          </span>
        </div>
      </div>
    </div>
  );
}
