import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanMarks, fromTheIntroDb, markKey, neighbors } from "./marks.js";

test("chave do episodio: outras linhas do mesmo fornecedor aproveitam a analise", () => {
  assert.equal(markKey("http://srv.tv:80/series/joao/1/123.mp4"), markKey("http://srv.tv:80/series/maria/2/123.mp4"));
  assert.notEqual(markKey("http://srv.tv/series/a/b/123.mp4"), markKey("http://srv.tv/series/a/b/124.mp4"));
  assert.notEqual(markKey("http://cdn.tv/s1/e1/index.m3u8"), markKey("http://cdn.tv/s1/e2/index.m3u8"));
});

test("vizinhos: proximo da mesma temporada primeiro", () => {
  const eps = [
    { season: 1, episode: 9, url: "a" },
    { season: 1, episode: 10, url: "b" },
    { season: 2, episode: 1, url: "c" },
  ];
  assert.deepEqual(neighbors(eps, 1).map((e) => e.url), ["a", "c"]);
  assert.deepEqual(neighbors(eps, 0).map((e) => e.url), ["b"]);
});

test("TheIntroDB: abertura, creditos e cena pos-creditos", () => {
  assert.deepEqual(fromTheIntroDb({ intro: [{ start_ms: null, end_ms: 90000 }], credits: [{ start_ms: 1500000, end_ms: null }] }), { intro: [0, 90], credits: 1500, post: false });
  assert.equal(fromTheIntroDb({ credits: [{ start_ms: 1500000, end_ms: 1560000 }] }, 1620).post, true, "60 s depois dos creditos");
  assert.equal(fromTheIntroDb({ credits: [{ start_ms: 1500000, end_ms: 1610000 }] }, 1620).post, false);
  assert.equal(fromTheIntroDb({}), null);
  assert.equal(cleanMarks({ intro: [50, 40], credits: 0 }), null);
});

test("numero corrido do fornecedor vira temporada/EP do TMDB (One Piece)", async () => {
  const { absoluteNumber, toTmdbNumber, publicEpisodeMarks } = await import("./marks.js");
  // Fornecedor com tudo na temporada 1 (EP 1..1100)
  const one = Array.from({ length: 1100 }, (_, i) => ({ season: 1, episode: i + 1 }));
  assert.equal(absoluteNumber(one, { season: 1, episode: 500 }), 500);
  // Fornecedor por temporadas que recomecam no EP 1
  const split = [...Array.from({ length: 61 }, (_, i) => ({ season: 1, episode: i + 1 })), ...Array.from({ length: 16 }, (_, i) => ({ season: 2, episode: i + 1 }))];
  assert.equal(absoluteNumber(split, { season: 2, episode: 3 }), 64);
  // Fornecedor com numero corrido dentro da temporada (T2 EP 62..77)
  const run = [...Array.from({ length: 61 }, (_, i) => ({ season: 1, episode: i + 1 })), ...Array.from({ length: 16 }, (_, i) => ({ season: 2, episode: 62 + i }))];
  assert.equal(absoluteNumber(run, { season: 2, episode: 64 }), 64);
  assert.equal(absoluteNumber(one, { season: 0, episode: 1 }), 0, "especiais ficam de fora");

  const counts = [{ season: 1, count: 61 }, { season: 2, count: 16 }, { season: 3, count: 14 }];
  assert.deepEqual(toTmdbNumber(counts, 1), { season: 1, episode: 1 });
  assert.deepEqual(toTmdbNumber(counts, 61), { season: 1, episode: 61 });
  assert.deepEqual(toTmdbNumber(counts, 62), { season: 2, episode: 1 });
  assert.deepEqual(toTmdbNumber(counts, 80), { season: 3, episode: 3 });
  assert.equal(toTmdbNumber(counts, 999), null);

  // A TheIntroDB so conhece a T3 EP 3 do TMDB; o fornecedor chama de T1 EP 80.
  const asked = [];
  const lookup = async (id, s, e) => {
    asked.push(`${s}x${e}`);
    return s === 3 && e === 3 ? { intro: [40, 130], credits: null, post: false } : null;
  };
  const m = await publicEpisodeMarks("37854", one, { season: 1, episode: 80 }, 0, { lookup, counts: async () => counts });
  assert.deepEqual(m, { intro: [40, 130], credits: null, post: false });
  assert.equal(asked[0], "1x80", "primeiro tenta o numero do fornecedor");
  // Achou direto: nao consulta mais nada.
  asked.length = 0;
  const direct = await publicEpisodeMarks("37854", split, { season: 3, episode: 3 }, 0, { lookup, counts: async () => counts });
  assert.ok(direct);
  assert.deepEqual(asked, ["3x3"]);
  // Sem chave do TMDB: ainda tenta o numero corrido na temporada 1.
  asked.length = 0;
  assert.equal(await publicEpisodeMarks("37854", split, { season: 2, episode: 3 }, 0, { lookup, counts: async () => null }), null);
  assert.deepEqual(asked, ["2x3", "1x64"]);
});
