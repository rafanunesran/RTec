import { useEffect, useMemo, useState } from "react";
import { Clapperboard, Eye, EyeOff, Film, Tv } from "lucide-react";
import { cn } from "@/lib/utils";
import { Dialog } from "@/components/ui";
import { loadHidden, loadSeen, setHidden, type SaverTitle } from "@/lib/saverprefs";
import { onRemoteRec } from "@/lib/sync";

/** "agora", "há 5 min", "há 3 h", "há 12 dias". */
function ago(t: number) {
  const min = Math.max(0, Math.round((Date.now() - t) / 60_000));
  if (min < 2) return "agora";
  if (min < 60) return `há ${min} min`;
  const h = Math.round(min / 60);
  if (h < 24) return `há ${h} h`;
  const d = Math.round(h / 24);
  return d === 1 ? "há 1 dia" : `há ${d} dias`;
}

/**
 * Configuracoes > Protecao de tela: titulos que ja passaram na protecao de tela deste perfil.
 * Tocar (ou OK no controle) em um titulo esconde ele da protecao; tocar de novo volta a mostrar.
 */
export default function SaverTitlesDialog({ open, onClose, viewerName }: { open: boolean; onClose: () => void; viewerName?: string }) {
  const [tick, setTick] = useState(0);
  useEffect(() => onRemoteRec(() => setTick((t) => t + 1)), []);

  const { items, hiddenKeys } = useMemo(() => {
    const hidden = loadHidden();
    const seen = loadSeen();
    const keys = new Set(hidden.map((h) => h.k));
    // Escondidos em outro aparelho (e que nao passaram aqui) tambem aparecem, para poder desfazer.
    const extra = hidden.filter((h) => !seen.some((s) => s.k === h.k)).map((h) => ({ ...h, t: 0 }));
    return { items: [...seen, ...extra], hiddenKeys: keys };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tick]);

  const toggle = (it: SaverTitle) => {
    setHidden(it, !hiddenKeys.has(it.k));
    setTick((t) => t + 1);
  };

  const count = hiddenKeys.size;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Títulos da proteção de tela"
      description={`${viewerName ? `Perfil ${viewerName}. ` : ""}Selecione um título para ele não aparecer mais na proteção de tela. Selecione de novo para voltar a mostrar.`}
      wide
    >
      {items.length ? (
        <>
          <p className="mb-3 text-sm text-muted-foreground">
            {items.length} {items.length === 1 ? "título apareceu" : "títulos apareceram"}
            {count ? ` · ${count} ${count === 1 ? "escondido" : "escondidos"}` : ""}
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            {items.map((it) => {
              const off = hiddenKeys.has(it.k);
              return (
                <button
                  key={it.k}
                  type="button"
                  onClick={() => toggle(it)}
                  aria-pressed={off}
                  className={cn(
                    "flex min-w-0 items-center gap-3 rounded-xl border p-2 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary",
                    off && "border-destructive/50 bg-destructive/10",
                  )}
                >
                  <span className="relative h-16 w-11 shrink-0 overflow-hidden rounded-md bg-muted">
                    {it.image ? (
                      <img src={it.image} alt="" loading="lazy" className={cn("h-full w-full object-cover", off && "opacity-40 grayscale")} />
                    ) : (
                      <span className="grid h-full w-full place-items-center text-muted-foreground">
                        {it.kind === "movie" ? <Film className="h-5 w-5" /> : <Tv className="h-5 w-5" />}
                      </span>
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={cn("line-clamp-2 text-sm font-semibold", off && "text-muted-foreground line-through")}>{it.name}</span>
                    <span className="mt-0.5 block text-xs text-muted-foreground">
                      {it.kind === "movie" ? "Filme" : "Série"}
                      {it.t ? ` · ${ago(it.t)}` : ""}
                    </span>
                  </span>
                  <span
                    className={cn(
                      "flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold",
                      off ? "bg-destructive/15 text-destructive" : "bg-primary/10 text-primary",
                    )}
                  >
                    {off ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    {off ? "Não aparece" : "Aparece"}
                  </span>
                </button>
              );
            })}
          </div>
        </>
      ) : (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-6 py-10 text-center text-sm text-muted-foreground">
          <Clapperboard className="h-8 w-8" />
          Nenhum título apareceu na proteção de tela deste perfil ainda. Ela começa depois de 5 minutos sem mexer no app.
        </div>
      )}
    </Dialog>
  );
}
