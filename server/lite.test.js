import test from "node:test";
import assert from "node:assert/strict";
import { liteArgs, litePlaylist } from "../public/proxy/server.mjs";

test("economizar dados: lista HLS com todos os pedacos de 6 s e o ultimo menor", () => {
  const m3u8 = litePlaylist(70, "u=x&c=1&e=2&s=3");
  const segs = m3u8.split("\n").filter((l) => l.startsWith("/api/player/lite?"));
  assert.equal(segs.length, 12);
  assert.equal(segs[0], "/api/player/lite?u=x&c=1&e=2&s=3&n=0");
  assert.match(m3u8, /#EXTINF:4\.000,\n\/api\/player\/lite\?u=x&c=1&e=2&s=3&n=11/);
  assert.match(m3u8, /#EXT-X-PLAYLIST-TYPE:VOD/);
  assert.match(m3u8, /#EXT-X-ENDLIST/);
});

test("economizar dados: ffmpeg limita a 720p e comeca no pedaco pedido com o tempo do filme", () => {
  const a = liteArgs("http://f/ep.mkv", 10, "/tmp/x");
  assert.ok(a.join(" ").includes("min(720,ih)"));
  assert.equal(a[a.indexOf("-ss") + 1], "60");
  assert.equal(a[a.indexOf("-output_ts_offset") + 1], "60");
  assert.equal(a[a.indexOf("-start_number") + 1], "10");
  const b = liteArgs("http://f/ep.mkv", 0, "/tmp/x");
  assert.ok(!b.includes("-ss") && !b.includes("-output_ts_offset"));
});
