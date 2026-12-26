import { test } from "node:test";
import assert from "node:assert/strict";
import { applyDetails, checkWishes, cleanWish, findInCatalog, setWish, tmdbShow, tvmazeShow, wishList } from "./wishlist.js";

const NOW = Date.parse("2026-12-26T12:00:00Z");

test("TVmaze e TMDB viram o mesmo formato, com a situacao da serie", () => {
  const a = tvmazeShow({ id: 5, name: "Série X", premiered: "2027-03-01", status: "In Development", image: { medium: "https://img/x.jpg" }, summary: "<p>Uma <b>série</b>.</p>", network: { name: "HBO" } }, NOW);
  assert.equal(a.key, "tvmaze:5");
  assert.equal(a.status, "upcoming");
  assert.equal(a.overview, "Uma série.");
  assert.equal(a.network, "HBO");
  assert.equal(tvmazeShow({ id: 6, name: "Velha", premiered: "2010-01-01", status: "Ended" }, NOW).status, "ended");
  assert.equal(tvmazeShow({ id: 7, name: "Sem data", premiered: null, status: "To Be Determined" }, NOW).status, "upcoming");
  const b = tmdbShow({ id: 9, name: "A Casa", original_name: "The House", first_air_date: "2024-05-01", poster_path: "/p.jpg" }, NOW);
  assert.deepEqual([b.key, b.year, b.original, b.poster.endsWith("/p.jpg")], ["tmdb:9", 2024, "The House", true]);
});

test("cleanWish recusa chave estranha e nome vazio", () => {
  assert.equal(cleanWish({ key: "outra:1", name: "x" }), null);
  assert.equal(cleanWish({ key: "tvmaze:1", name: "" }), null);
  const w = cleanWish({ key: "tvmaze:1", name: "Ok", poster: "http://inseguro", status: "zzz", year: "2027" });
  assert.deepEqual([w.poster, w.status, w.year], ["", "", 2027]);
});

test("acha na lista pelo nome, nome original ou nome no Brasil, sem confundir o ano", () => {
  const e = { name: "House of the Dragon", original: "", names: ["A Casa do Dragão"], year: 2022 };
  const items = [{ id: "s1", name: "A Casa do Dragao (2022)" }, { id: "s2", name: "House" }];
  assert.equal(findInCatalog(e, items)?.id, "s1");
  assert.equal(findInCatalog({ ...e, year: 2030 }, items), null, "ano muito diferente");
  assert.equal(findInCatalog({ name: "BR: Dark", year: 0 }, [{ id: "s3", name: "Dark [L]" }])?.id, "s3");
});

test("guarda, confere detalhes 1 vez por dia e marca quando chega", async () => {
  const doc = {};
  setWish(doc, cleanWish({ key: "tvmaze:10", name: "Nova Série", year: 2027 }), true, NOW);
  let calls = 0;
  const details = async () => (calls++, { status: "upcoming", premiere: "2027-02-01", next: { date: "2027-02-01", season: 1, episode: 1 }, names: ["Nova Serie BR"], network: "Max" });
  assert.deepEqual(await checkWishes(doc, { details, now: NOW }), []);
  assert.equal(doc.wish["tvmaze:10"].premiere, "2027-02-01");
  await checkWishes(doc, { details, now: NOW + 3600_000 });
  assert.equal(calls, 1, "nao busca de novo no mesmo dia");
  const arrived = await checkWishes(doc, { details, now: NOW + 7200_000, catalogItems: [{ id: "s77", name: "Nova Serie BR", logo: "l.png", series_id: "77" }] });
  assert.equal(arrived.length, 1);
  assert.deepEqual(wishList(doc)[0].found.id, "s77");
  setWish(doc, { key: "tvmaze:10" }, false);
  assert.deepEqual(wishList(doc), []);
  assert.equal(applyDetails({ a: 1 }, null).a, 1);
});
