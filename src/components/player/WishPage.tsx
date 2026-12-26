import { useEffect, useRef, useState } from "react";
import { Bell, BellPlus, BellRing, Check, ChevronRight, Clapperboard, Loader2, Play, Search, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button, EmptyState, Input, Skeleton } from "@/components/ui";
import { tvScreenOn } from "@/lib/tvnav";
import { alertOn, setEpAlert, useEpAlerts } from "@/lib/epalerts";
import { addWish, removeWish, searchShows, useWishes, wishLabel, wishSeen, type SeriesCard, type Show, type Wish } from "@/lib/wishlist";

// Pagina "Quero assistir": busca qualquer serie (mesmo fora da lista do cliente ou que ainda nao estreou)
// e guarda as que ele quer. Quando a serie chega na lista, o sino avisa e o alerta de novos EPs dela liga.

export default function WishPage({
  tv,
  initialQuery = "",
  inList,
  onOpenSeries,
}: {
  tv?: boolean;
  initialQuery?: string;
  /** Listas M3U: o aparelho confere se a serie esta na lista (na Xtream o servidor ja responde). */
  inList: (s: Show) => SeriesCard | null;
  onOpenSeries: (s: SeriesCard) => void;
}) {
  const wishes = useWishes();
  useEpAlerts(); // redesenha o sino das series que ja estao na lista
  const [query, setQuery] = useState(initialQuery);
  const [result, setResult] = useState<{ term: string; items: Show[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);
  const term = query.trim();

  useEffect(() => {
    if (term.length < 2) {
      setResult(null);
      setLoading(false);
      return;
    }
    const n = ++seq.current;
    setLoading(true);
    setFailed(false);
    const t = setTimeout(() => {
      searchShows(term)
        .then((r) => n === seq.current && setResult({ term, items: r.items.map((s) => ({ ...s, in_list: s.in_list || inList(s) })) }))
        .catch(() => n === seq.current && setFailed(true))
        .finally(() => n === seq.current && setLoading(false));
    }, 450);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [term]);

  const wished = new Set(wishes.map((w) => w.key));
  const toggle = (s: Show) => {
    if (wished.has(s.key)) {
      void removeWish(s).catch(() => toast.error("Não deu para tirar agora. Tente de novo."));
      toast(`${s.name} saiu de Quero assistir`);
    } else {
      void addWish(s).catch(() => toast.error("Não deu para guardar agora. Tente de novo."));
      toast.success(`Vamos avisar quando ${s.name} chegar na sua lista`);
    }
  };
  const toggleBell = (c: SeriesCard) => {
    const on = !alertOn(c.id);
    void setEpAlert({ id: c.id, name: c.name, logo: c.logo, series_id: c.series_id }, on).catch(() => toast.error("Não deu para mudar o alerta agora."));
    toast(on ? `Alerta de novos episódios de ${c.name} ligado` : `Alerta de ${c.name} desligado`);
  };
  const openArrived = (w: Wish) => {
    if (!w.found) return;
    wishSeen(w.key);
    onOpenSeries(w.found);
  };

  const arrivedList = wishes.filter((w) => w.found);
  const waiting = wishes.filter((w) => !w.found);
  const h3 = cn("mb-3 flex items-center gap-2 font-bold tracking-tight", tv ? "text-xl" : "text-base");

  return (
    <div className="space-y-8">
      <div className="space-y-1">
        <h2 className={cn("flex items-center gap-2 font-bold tracking-tight", tv ? "text-2xl" : "text-lg")}>
          <BellPlus className="h-5 w-5 text-primary" /> Quero assistir
        </h2>
        <p className={cn("text-muted-foreground", tv ? "text-base" : "text-sm")}>
          Busque qualquer série, mesmo as que ainda não saíram ou não estão na sua lista. Avisamos aqui e no sino quando ela chegar.
        </p>
      </div>

      <div className="relative">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          className={cn("pl-10", tv ? "h-14 text-lg" : "h-12 text-base")}
          aria-label="Buscar qualquer série"
          placeholder="Nome da série (ex.: The Last of Us)"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoFocus={!tvScreenOn()}
          enterKeyHint="search"
        />
        {loading && <Loader2 className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-primary" />}
      </div>

      {term.length >= 2 && (
        <section aria-live="polite">
          {failed ? (
            <EmptyState icon={<Search className="h-6 w-6" />} title="Não deu para buscar agora" text="Confira a internet e tente de novo." />
          ) : !result || result.term !== term ? (
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {Array.from({ length: 6 }).map((_, i) => (
                <Skeleton key={i} className="h-32 rounded-2xl" />
              ))}
            </div>
          ) : !result.items.length ? (
            <EmptyState icon={<Search className="h-6 w-6" />} title="Nenhuma série encontrada" text="Tente o nome original (em inglês) ou outro jeito de escrever." />
          ) : (
            <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {result.items.map((s) => (
                <ShowCard key={s.key} show={s} tv={tv} wished={wished.has(s.key)} bell={!!s.in_list && alertOn(s.in_list.id)} onToggle={() => toggle(s)} onOpen={() => s.in_list && onOpenSeries(s.in_list)} onBell={() => s.in_list && toggleBell(s.in_list)} />
              ))}
            </ul>
          )}
        </section>
      )}

      {!!arrivedList.length && (
        <section>
          <h3 className={h3}>
            <BellRing className="h-5 w-5 text-primary" /> Chegaram na sua lista
          </h3>
          <ul className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
            {arrivedList.map((w) => (
              <WishRow key={w.key} wish={w} highlight onOpen={() => openArrived(w)} />
            ))}
          </ul>
        </section>
      )}

      {waiting.length ? (
        <section>
          <h3 className={h3}>
            <Bell className="h-5 w-5 text-muted-foreground" /> Aguardando ({waiting.length})
          </h3>
          <ul className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
            {waiting.map((w) => (
              <WishRow key={w.key} wish={w} onRemove={() => {
                void removeWish(w).catch(() => toast.error("Não deu para tirar agora. Tente de novo."));
                toast(`${w.name} saiu de Quero assistir`);
              }} />
            ))}
          </ul>
        </section>
      ) : (
        !arrivedList.length &&
        term.length < 2 && (
          <EmptyState
            icon={<BellPlus className="h-6 w-6" />}
            title="Nenhuma série aguardada"
            text="Busque acima a série que você quer ver e toque em “Avisar quando chegar”."
          />
        )
      )}
    </div>
  );
}

function Poster({ src, className }: { src: string; className?: string }) {
  return (
    <div className={cn("flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted ring-1 ring-border", className)}>
      {src ? <img src={src} alt="" loading="lazy" className="h-full w-full object-cover" onError={(e) => (e.currentTarget.style.display = "none")} /> : <Clapperboard className="h-5 w-5 text-muted-foreground" />}
    </div>
  );
}

function ShowCard({ show: s, tv, wished, bell, onToggle, onOpen, onBell }: { show: Show; tv?: boolean; wished: boolean; bell: boolean; onToggle: () => void; onOpen: () => void; onBell: () => void }) {
  const label = wishLabel(s);
  const meta = [s.year || "", s.network].filter(Boolean).join(" · ");
  return (
    <li className={cn("flex gap-3 rounded-2xl border bg-card p-3", wished && "border-primary/50 bg-primary/[0.06]")}>
      <Poster src={s.poster} className={tv ? "h-36 w-24" : "h-32 w-[86px]"} />
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="line-clamp-2 font-semibold leading-tight">{s.name}</div>
        {s.original && s.original !== s.name && <div className="truncate text-xs text-muted-foreground">{s.original}</div>}
        <div className="mt-0.5 truncate text-xs text-muted-foreground">{[meta, label !== String(s.year) ? label : ""].filter(Boolean).join(" · ")}</div>
        {!tv && s.overview && <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{s.overview}</p>}
        <div className="mt-auto flex flex-wrap gap-2 pt-2">
          {s.in_list ? (
            <>
              <Button size="sm" onClick={onOpen}>
                <Play /> Na sua lista · Abrir
              </Button>
              <Button size="sm" variant={bell ? "secondary" : "outline"} onClick={onBell} aria-pressed={bell}>
                {bell ? <BellRing /> : <Bell />} {bell ? "Avisando EPs" : "Avisar EPs"}
              </Button>
            </>
          ) : (
            <Button size="sm" variant={wished ? "secondary" : "default"} onClick={onToggle} aria-pressed={wished}>
              {wished ? <Check /> : <BellPlus />} {wished ? "Vamos avisar" : "Avisar quando chegar"}
            </Button>
          )}
        </div>
      </div>
    </li>
  );
}

function WishRow({ wish: w, highlight, onOpen, onRemove }: { wish: Wish; highlight?: boolean; onOpen?: () => void; onRemove?: () => void }) {
  const body = (
    <>
      <Poster src={w.poster || w.found?.logo || ""} className="h-14 w-10" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-semibold">{w.name}</div>
        <div className={cn("truncate text-xs", highlight ? "text-primary" : "text-muted-foreground")}>{wishLabel(w) || "Aguardando chegar na sua lista"}</div>
      </div>
      {highlight && <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />}
    </>
  );
  return (
    <li className={cn("flex items-center gap-1 rounded-2xl border bg-card p-1.5", highlight && "border-primary/50 bg-primary/[0.06]")}>
      {onOpen ? (
        <button onClick={onOpen} className="flex min-w-0 flex-1 items-center gap-3 rounded-xl p-1.5 text-left transition-colors hover:bg-muted focus-visible:bg-muted">
          {body}
        </button>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-3 p-1.5">{body}</div>
      )}
      {onRemove && (
        <button
          onClick={onRemove}
          className="grid h-10 w-10 shrink-0 place-items-center rounded-xl text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:bg-muted"
          aria-label={`Tirar ${w.name} de Quero assistir`}
          title="Tirar da lista"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      )}
    </li>
  );
}
