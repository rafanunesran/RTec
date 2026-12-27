import type { Channel } from "@/lib/api";

// "Economizar dados": filmes e episodios convertidos pelo servidor de video (Oracle) para no maximo 720p.
// O fornecedor manda um formato so (as vezes 1080p/4K, ~3 GB por episodio); convertido fica perto de 0,8 GB
// por hora. Escolha lembrada no aparelho: desligado, sempre ligado ou so nos dados moveis (4G/5G).

export type SaverMode = "off" | "on" | "mobile";

const KEY = "rtec:data-saver";

export function saverMode(): SaverMode {
  try {
    const v = localStorage.getItem(KEY);
    return v === "on" || v === "mobile" ? v : "off";
  } catch {
    return "off";
  }
}

export function saveSaverMode(m: SaverMode) {
  try {
    localStorage.setItem(KEY, m);
  } catch {
    /* sem armazenamento: vale so agora */
  }
}

type Conn = { type?: string; addEventListener?: (e: string, f: () => void) => void; removeEventListener?: (e: string, f: () => void) => void };
const conn = () => (navigator as Navigator & { connection?: Conn }).connection;

/** O aparelho esta nos dados moveis agora (so Android informa; nos outros fica "nao sei" = false). */
export const onMobileData = () => conn()?.type === "cellular";

/** Se este modo economiza agora. */
export const saverActive = (m: SaverMode) => m === "on" || (m === "mobile" && onMobileData());

/** Avisa quando o aparelho troca de Wi-Fi para dados moveis (ou o contrario). */
export function watchConnection(f: () => void): () => void {
  const c = conn();
  c?.addEventListener?.("change", f);
  return () => c?.removeEventListener?.("change", f);
}

/**
 * Link da versao economica (HLS 720p) no servidor de video: mesma assinatura do link do proxy dele, outro caminho.
 * t = segundo onde vai comecar (o servidor ja comeca a converter dali). Vazio sem servidor de video.
 */
export function liteLink(channel: Channel, t = 0): string {
  if (channel.kind !== "movie" && channel.kind !== "series") return "";
  for (const l of [channel.fallback, channel.src, channel.alt]) {
    if (!l) continue;
    try {
      const u = new URL(l, location.href);
      if (u.origin === location.origin || u.pathname !== "/api/player/proxy") continue;
      u.pathname = "/api/player/lite";
      if (t > 0) u.searchParams.set("t", String(Math.floor(t)));
      return u.href;
    } catch {
      /* link invalido */
    }
  }
  return "";
}
