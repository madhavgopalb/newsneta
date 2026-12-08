import assert from "node:assert/strict";
import { File } from "node:buffer";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { validVideoSignature } from "../netlify/functions/cms.mjs";

const page = await readFile(new URL("../index.html", import.meta.url), "utf8");
const cms = await readFile(new URL("../netlify/functions/cms.mjs", import.meta.url), "utf8");
const core = await readFile(new URL("../netlify/lib/news-core.js", import.meta.url), "utf8");

test("Studio exposes a device-first short-video workflow to Admin and Reporter", () => {
  assert.match(page, /\["video","Short Videos"\]/);
  assert.match(page, /id="storyUploadForm" data-short-video="true"/);
  assert.match(page, /id="cmsMediaUpload"[^>]+capture="environment"[^>]+required/);
  assert.match(page, /Recommended 15-90 seconds; maximum 180 seconds and 100 MB/);
  assert.doesNotMatch(page.slice(page.indexOf("function cmsVideoScreen"), page.indexOf("function cmsWorkflowAudit")), /Video URL \/ Upload Path|Thumbnail URL/);
});

test("short-video upload limits and duration validation are enforced in the browser", () => {
  assert.match(page, /video:\{max:100 \* 1024 \* 1024/);
  assert.match(page, /if\(duration > 180\)/);
  assert.match(page, /createVideoPosterFile/);
  assert.match(page, /article\.featuredMediaId = video\?\.id/);
  assert.match(page, /article\.posterMediaId = poster\?\.id/);
});

test("server accepts supported containers only after magic-byte validation", async () => {
  const mp4 = new File([Uint8Array.from([0,0,0,24,0x66,0x74,0x79,0x70,0x69,0x73,0x6f,0x6d])], "clip.mp4", { type: "video/mp4" });
  const webm = new File([Uint8Array.from([0x1a,0x45,0xdf,0xa3,0,0,0,0])], "clip.webm", { type: "video/webm" });
  const fake = new File(["not a video"], "clip.mp4", { type: "video/mp4" });
  assert.equal(await validVideoSignature(mp4), true);
  assert.equal(await validVideoSignature(webm), true);
  assert.equal(await validVideoSignature(fake), false);
  assert.match(cms, /"video\/quicktime"/);
  assert.match(cms, /NEWSNETA_VIDEO_MAX_MB/);
});

test("poster and video remain associated through approval and public serialization", () => {
  assert.match(cms, /posterMediaId/);
  assert.match(cms, /UPDATE media_assets SET article_id=\$1/);
  assert.match(cms, /processingStatus: "ready"/);
  assert.match(core, /durationSeconds: Number\(row\.featured_media/);
});

test("public Reels keep permanent story links, sharing and controlled playback", () => {
  assert.match(page, /data-share-video=/);
  assert.match(page, /shareStoryTo\("native", story\)/);
  assert.match(page, /new URL\(`\/news\/\$\{encodeURIComponent\(identity\)\}`/);
  assert.match(page, /pauseOtherNewsVideos/);
  assert.match(page, /IntersectionObserver/);
});
