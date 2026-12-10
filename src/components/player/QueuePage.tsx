import { ArrowDown, ArrowUp, ChevronsUp, Film, LayoutGrid, ListVideo, Play, X } from "lucide-react";
import type { Channel } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button, EmptyState } from "@/components/ui";

// "Minha fila": filmes e series que a pessoa quer assistir, na ordem de prioridade dela.
// Reordenar por botoes (subir, descer, primeiro) funciona igual no toque, no mouse e no controle da TV:
// o foco fica no mesmo botao do titulo que mudou de lugar, entao da para subir varias posicoes apertando OK.

const hideBroken = (e: { currentTarget: HTMLImageElement }) => (e.currentTarget.style.display = "none");

export default function QueuePage({
  items,
  tv,
  status,
  onStart,
  onOpen,
  onMove,
  onRemove,
  onExplore,
}: {
  items: Channel[];
  tv: boolean;
  /** "Parou em T1 E3", "Faltam 40 min"... */
  status: (c: Channel) => string;
  onStart: (c: Channel) => void;
  onOpen: (c: Channel) => void;
  onMove: (id: string, to: number) => void;
  onRemove: (c: Channel) => void;
  onExplore: () => void;
}) {
  if (!items.length) {
    return (
      <EmptyState
        icon={<ListVideo className="h-6 w-6" />}
        title="Sua fila está vazia"
        text='Abra um filme ou uma série e toque em "Fila" para guardar o que você quer assistir. Aqui você organiza a ordem.'
        action={
          <Button variant="gradient" onClick={onExplore}>
            <LayoutGrid /> Explorar tudo
          </Button>
        }
      />
    );
  }
  const icon = tv ? "h-5 w-5" : "h-4 w-4";
  const ctl = cn("grid shrink-0 place-items-center rounded-full text-muted-foreground ring-1 ring-border transition-colors hover:bg-accent hover:text-foreground", tv ? "h-12 w-12" : "h-9 w-9");
  return (
    <div className="space-y-4">
      <div className="flex items-end justify-between gap-3 px-1">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-bold tracking-tight">
            <ListVideo className="h-5 w-5 text-primary" /> Minha fila
          </h2>
          <p className="text-xs text-muted-foreground">
            {items.length} {items.length === 1 ? "título" : "títulos"}. Use as setas para mudar a prioridade; quando um termina, o próximo da fila é oferecido.
          </p>
        </div>
      </div>
      <ol className="space-y-2">
        {items.map((c, i) => {
          const st = status(c);
          return (
            <li key={c.id} className={cn("flex items-center gap-3 rounded-2xl border bg-card/60 p-2 pr-3", i === 0 && "border-primary/40 bg-primary/5")}>
              <span className={cn("w-6 shrink-0 text-center font-bold tabular-nums text-muted-foreground", tv ? "text-lg" : "text-sm", i === 0 && "text-primary")}>{i + 1}</span>
              <button type="button" onClick={() => onOpen(c)} className="group flex min-w-0 flex-1 items-center gap-3 rounded-xl text-left" title="Abrir">
                <div className={cn("relative flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-gradient-to-b from-secondary to-card ring-1 ring-border group-hover:ring-primary/50 group-focus-visible:ring-2 group-focus-visible:ring-primary", tv ? "h-24 w-16" : "h-20 w-14")}>
                  {c.logo ? <img src={c.logo} alt="" loading="lazy" className="h-full w-full object-cover" onError={hideBroken} /> : <Film className="h-5 w-5 text-muted-foreground" />}
                </div>
                <div className="min-w-0">
                  <div className={cn("line-clamp-2 font-semibold", tv ? "text-base" : "text-sm")}>{c.name}</div>
                  <div className="text-xs text-muted-foreground">
                    {c.kind === "series" ? "Série" : "Filme"}
                    {st ? ` · ${st}` : ""}
                  </div>
                  {i === 0 && <div className="mt-0.5 text-[11px] font-semibold uppercase tracking-wide text-primary">Próximo</div>}
                </div>
              </button>
              <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                <button type="button" onClick={() => onStart(c)} className={cn(ctl, "bg-foreground text-background ring-0 hover:bg-foreground/90 hover:text-background")} aria-label={`Assistir ${c.name}`} title="Assistir">
                  <Play className={cn(icon, "fill-current")} />
                </button>
                <button type="button" onClick={() => onMove(c.id, i - 1)} aria-disabled={i === 0} className={cn(ctl, i === 0 && "opacity-30")} aria-label="Subir na fila" title="Subir">
                  <ArrowUp className={icon} />
                </button>
                <button type="button" onClick={() => onMove(c.id, i + 1)} aria-disabled={i === items.length - 1} className={cn(ctl, i === items.length - 1 && "opacity-30")} aria-label="Descer na fila" title="Descer">
                  <ArrowDown className={icon} />
                </button>
                <button type="button" onClick={() => onMove(c.id, 0)} aria-disabled={i === 0} className={cn(ctl, "hidden sm:grid", tv && "grid", i === 0 && "opacity-30")} aria-label="Pôr em primeiro" title="Pôr em primeiro">
                  <ChevronsUp className={icon} />
                </button>
                <button type="button" onClick={() => onRemove(c)} className={ctl} aria-label={`Tirar ${c.name} da fila`} title="Tirar da fila">
                  <X className={icon} />
                </button>
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
