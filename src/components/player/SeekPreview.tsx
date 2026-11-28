import { useEffect, useRef, useState, type MutableRefObject } from "react";
import type { HlsVideo } from "@/components/VideoPlayer";
import { cn } from "@/lib/utils";

/**
 * Miniatura da cena na barra de tempo (filmes e series).
 *
 * Enquanto o usuario escolhe o ponto, um segundo <video> escondido (sem som) abre o mesmo link e pula
 * para o tempo escolhido; cada quadro pronto e copiado para um <canvas> que aparece em cima da barra.
 * Desenhar no canvas funciona mesmo sem CORS (so ler os pixels e que seria bloqueado).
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

const failed = new Set<string>(); // links em que a miniatura nao abriu (nesta sessao)

type Session = { src: string; el: HTMLVideoElement; stop: () => void };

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
  stopRef: MutableRefObject<(() => void) | null>;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const holderRef = useRef<HTMLDivElement>(null);
  const session = useRef<Session | null>(null);
  const want = useRef<number | null>(null); // tempo que a miniatura deve mostrar
  const seekTimer = useRef<ReturnType<typeof setTimeout>>();
  const [shownAt, setShownAt] = useState<number | null>(null); // tempo exibido (fica 1 s depois de soltar)
  const [hasFrame, setHasFrame] = useState(false);
  const [busy, setBusy] = useState(false);
  const [disabled, setDisabled] = useState(previewOff);
  const hideTimer = useRef<ReturnType<typeof setTimeout>>();

  const stop = () => {
    clearTimeout(seekTimer.current);
    const s = session.current;
    session.current = null;
    if (s) s.stop();
    setBusy(false);
  };
  stopRef.current = stop;

  /** Copia o quadro atual do video da miniatura para o canvas. */
  const draw = (el: HTMLVideoElement) => {
    const c = canvasRef.current;
    if (!c || !el.videoWidth) return;
    const w = c.width;
    const h = Math.round((w * el.videoHeight) / el.videoWidth) || Math.round((w * 9) / 16);
    if (c.height !== h) c.height = h;
    try {
      c.getContext("2d")?.drawImage(el, 0, 0, w, h);
      setHasFrame(true);
    } catch {
      /* quadro ainda indisponivel */
    }
  };

  const seekPreview = (el: HTMLVideoElement) => {
    const t = want.current;
    if (t === null || el.readyState < 1) return;
    if (Math.abs(el.currentTime - t) < 0.5 && el.readyState >= 2) {
      draw(el);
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
    const holder = holderRef.current;
    if (!main || !holder) return null;
    const hls = (main as HlsVideo).hls;
    const src = hls?.url || (main.currentSrc && !main.currentSrc.startsWith("blob:") ? main.currentSrc : "");
    if (!src || failed.has(src)) return null;
    const el = document.createElement("video");
    el.muted = true;
    el.playsInline = true;
    el.preload = "auto";
    el.setAttribute("playsinline", "");
    el.setAttribute("aria-hidden", "true");
    // Precisa estar na tela para alguns navegadores decodificarem o quadro: fica minusculo e transparente.
    el.style.cssText = "position:absolute;width:2px;height:2px;opacity:0.01;pointer-events:none;left:0;top:0";
    holder.appendChild(el);

    let alive = true;
    let destroyHls: (() => void) | null = null;
    const onSeeked = () => {
      if (!alive) return;
      draw(el);
      // Mexeu de novo enquanto carregava: vai para o ponto novo.
      if (want.current !== null && Math.abs(el.currentTime - want.current) > 1) seekPreview(el);
      else setBusy(false);
    };
    const onMeta = () => alive && seekPreview(el);
    const onErr = () => {
      if (!alive) return;
      failed.add(src);
      stop();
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
      p.on(Hls.Events.MANIFEST_PARSED, () => alive && p.startLoad(want.current ?? 0));
      p.on(Hls.Events.ERROR, (_e, d) => d.fatal && onErr());
      p.loadSource(src);
      p.attachMedia(el);
      destroyHls = () => p.destroy();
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
      hideTimer.current = setTimeout(() => {
        setShownAt(null);
        setHasFrame(false);
      }, 1000);
      return;
    }
    clearTimeout(hideTimer.current);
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
          const s = await open();
          if (want.current === null) {
            s?.stop();
            return;
          }
          if (!s) {
            setBusy(false);
            return;
          }
          session.current = s;
        }
        seekPreview(session.current.el);
      },
      tv ? 250 : 120,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [time, disabled]);

  // Fechou o player no meio: desliga tudo.
  useEffect(
    () => () => {
      clearTimeout(hideTimer.current);
      stop();
      stopRef.current = null;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const at = shownAt;
  const pct = at !== null && dur > 0 ? Math.max(0, Math.min(100, (at / dur) * 100)) : 0;
  const width = tv ? 320 : 176;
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
        <div className="relative w-full" style={{ aspectRatio: "16 / 9" }}>
          <canvas
            ref={canvasRef}
            width={tv ? 320 : 240}
            height={tv ? 180 : 135}
            data-testid="seek-preview"
            className={cn("absolute inset-0 h-full w-full object-contain transition-opacity", hasFrame ? (busy ? "opacity-60" : "opacity-100") : "opacity-0")}
          />
          {!hasFrame && !disabled && busy && (
            <div className="absolute inset-0 flex items-center justify-center">
              <span className="h-6 w-6 animate-spin rounded-full border-2 border-white/30 border-t-white" />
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
