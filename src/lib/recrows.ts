import type { Channel } from "@/lib/api";
import { normTitle } from "@/lib/titlekey";

// Fileiras "Para voce": o mesmo titulo nao aparece em duas fileiras.
// Um anime de acao e fantasia, por exemplo, viria no topo de "Action" e de "Fantasy". As fileiras
// escolhem uma de cada vez (na ordem da tela), cada uma pegando o melhor titulo dela que ainda nao
// foi usado; assim nenhuma fileira fica com todos os melhores e as outras so com o que sobrou.

const keyOf = (c: Channel) => normTitle(c.name) || c.id;

/**
 * lists: itens de cada fileira, ja na ordem de preferencia (mais bem avaliados primeiro).
 * Devolve as fileiras sem repeticao, com ate `max` itens. Fileira que perdeu itens para as outras e
 * ficou com menos de `min` some (null), para nao mostrar uma fileira com 1 ou 2 cards.
 */
export function spreadRows(lists: Channel[][], max = 24, min = 3): (Channel[] | null)[] {
  // Fileira que sumiria devolve os titulos dela para as outras: reparte de novo sem ela.
  const off = lists.map(() => false);
  for (;;) {
    const r = spreadOnce(lists.map((l, i) => (off[i] ? [] : l)), max, min);
    const drop = r.findIndex((x, i) => x === null && !off[i]);
    if (drop < 0) return r.map((x, i) => (off[i] ? null : x));
    off[drop] = true;
  }
}

function spreadOnce(lists: Channel[][], max: number, min: number): (Channel[] | null)[] {
  const used = new Set<string>();
  const out: Channel[][] = lists.map(() => []);
  const pos = lists.map(() => 0);
  const lost = lists.map(() => false);
  let moved = true;
  while (moved) {
    moved = false;
    lists.forEach((list, i) => {
      if (out[i].length >= max) return;
      while (pos[i] < list.length) {
        const c = list[pos[i]++];
        const k = keyOf(c);
        if (used.has(k)) {
          if (!out[i].some((x) => keyOf(x) === k)) lost[i] = true;
          continue;
        }
        used.add(k);
        out[i].push(c);
        moved = true;
        return;
      }
    });
  }
  return out.map((r, i) => (lost[i] && r.length < min ? null : r));
}
