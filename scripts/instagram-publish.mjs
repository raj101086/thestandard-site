// Publishes a post from src/content/post/ to Instagram.
//
// Usage:
//   node scripts/instagram-publish.mjs [--dry-run] src/content/post/whiplash.md [...more files]
//
// A post is only published if its frontmatter has an `instagram:` caption.
// Optional frontmatter fields:
//   instagram_aspect: "16:9" | "4:5" | "1:1" | "1.91:1"   (default "16:9"; all photos are cropped to this)
//   instagram_max_photos: 4                      (default 1, the hero only; up to 10 makes a carousel)
//   instagram_story: false                       (default true; posts the hero as a Story too)
//   instagram_fit: "pad"                         (default "crop"; "pad" shows the whole image on a black background)
//
// Environment:
//   IG_USER_ID       Instagram professional account ID
//   IG_ACCESS_TOKEN  Long-lived access token with instagram_business_content_publish
//   IG_GRAPH_BASE    Optional, default https://graph.instagram.com/v23.0

import { readFileSync } from "node:fs";

const GRAPH = process.env.IG_GRAPH_BASE || "https://graph.instagram.com/v23.0";
const MAX_CAPTION = 2200;
const MAX_HASHTAGS = 30;
const ASPECTS = { "16:9": "16:9", "4:5": "4:5", "1:1": "1:1", "1.91:1": "1.91" };

// ---------- frontmatter ----------

function unquote(v) {
  v = v.trim();
  if (v.startsWith('"') && v.endsWith('"')) {
    return v.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\\\/g, "\\");
  }
  if (v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (v.startsWith("[") && v.endsWith("]")) {
    return v.slice(1, -1).split(",").map((s) => unquote(s)).filter((s) => s !== "");
  }
  return v;
}

export function parsePost(text) {
  text = text.replace(/^﻿/, "").replace(/^\s+(?=---)/, "");
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) throw new Error("No frontmatter found");
  const lines = m[1].split(/\r?\n/);
  const data = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    const [, key, rest] = kv;
    if (/^[|>][-+]?$/.test(rest.trim())) {
      // block scalar: collect indented lines
      const folded = rest.trim().startsWith(">");
      const block = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1].trim() === "")) {
        block.push(lines[++i]);
      }
      while (block.length && block[block.length - 1].trim() === "") block.pop();
      const indent = Math.min(...block.filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0].length));
      const body = block.map((l) => l.slice(indent));
      data[key] = folded ? body.join(" ").replace(/ {2,}/g, " ") : body.join("\n");
    } else {
      data[key] = unquote(rest);
    }
  }
  return { data, body: m[2] };
}

// ---------- images ----------

function cloudinary(url, transform) {
  const marker = "/image/upload/";
  const i = url.indexOf(marker);
  if (i === -1) return url; // not Cloudinary: used as-is, must already be a public JPEG
  return url.slice(0, i + marker.length) + transform + "/" + url.slice(i + marker.length);
}

export function buildPlan(text, file = "") {
  const { data, body } = parsePost(text);
  if (!data.instagram || typeof data.instagram !== "string" || !data.instagram.trim()) {
    return { skip: `no instagram: caption in ${file}` };
  }

  const caption = data.instagram.trim();
  const problems = [];
  if (caption.length > MAX_CAPTION) problems.push(`caption is ${caption.length} characters (max ${MAX_CAPTION})`);
  const tags = caption.match(/#[\p{L}\p{N}_]+/gu) || [];
  if (tags.length > MAX_HASHTAGS) problems.push(`caption has ${tags.length} hashtags (max ${MAX_HASHTAGS})`);

  const aspectKey = String(data.instagram_aspect || "16:9");
  const ar = ASPECTS[aspectKey];
  if (!ar) problems.push(`instagram_aspect must be one of ${Object.keys(ASPECTS).join(", ")}`);

  const sources = [];
  if (data.img) sources.push(data.img);
  for (const im of body.matchAll(/!\[[^\]]*\]\(\s*(\S+?)\s*(?:"[^"]*")?\)/g)) sources.push(im[1]);
  const unique = [...new Set(sources)];
  const max = Math.min(Number(data.instagram_max_photos) || 1, 10);
  const fit = String(data.instagram_fit || "crop");
  if (!["crop", "pad"].includes(fit)) problems.push('instagram_fit must be "crop" or "pad"');
  const transform = fit === "pad"
    ? `c_pad,ar_${ar},w_1080,b_black,f_jpg,q_auto`
    : `c_fill,ar_${ar},g_auto,w_1080,f_jpg,q_auto`;
  const photos = unique.slice(0, max).map((u) => cloudinary(u, transform));
  if (!photos.length) problems.push("no images found (img or ![]() in the body)");

  // Story candidates, best first. The first one Cloudinary serves as a JPEG is used.
  const stories = data.instagram_story === false || !data.img
    ? []
    : [
        cloudinary(data.img, "c_pad,w_1080,h_1920,b_blurred:400:15,f_jpg,q_auto"),
        cloudinary(data.img, "c_pad,w_1080,h_1920,b_black,f_jpg,q_auto"),
      ];

  return { title: data.title, caption, photos, stories, problems };
}

// ---------- Graph API ----------

async function graph(path, params = {}, method = "POST") {
  const token = process.env.IG_ACCESS_TOKEN;
  const url = new URL(`${GRAPH}/${path}`);
  let res;
  if (method === "GET") {
    for (const [k, v] of Object.entries({ ...params, access_token: token })) url.searchParams.set(k, v);
    res = await fetch(url);
  } else {
    res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...params, access_token: token }),
    });
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    throw new Error(`${method} ${path} failed: ${JSON.stringify(json.error || json)}`);
  }
  return json;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntilReady(id) {
  const waits = [3, 10, 30, 60, 60, 60, 60];
  for (const s of waits) {
    await sleep(s * 1000);
    const { status_code } = await graph(id, { fields: "status_code" }, "GET");
    if (status_code === "FINISHED") return;
    if (status_code === "ERROR" || status_code === "EXPIRED") throw new Error(`container ${id} is ${status_code}`);
  }
  throw new Error(`container ${id} not ready after 5 minutes`);
}

async function publish(containerId) {
  await waitUntilReady(containerId);
  const { id } = await graph(`${process.env.IG_USER_ID}/media_publish`, { creation_id: containerId });
  return id;
}

async function postFeed(plan) {
  const user = process.env.IG_USER_ID;
  if (plan.photos.length === 1) {
    const { id } = await graph(`${user}/media`, { image_url: plan.photos[0], caption: plan.caption });
    return publish(id);
  }
  const children = [];
  for (const image_url of plan.photos) {
    const { id } = await graph(`${user}/media`, { image_url, is_carousel_item: "true" });
    children.push(id);
  }
  for (const c of children) await waitUntilReady(c);
  const { id } = await graph(`${user}/media`, {
    media_type: "CAROUSEL",
    children: children.join(","),
    caption: plan.caption,
  });
  return publish(id);
}

async function postStory(plan) {
  const { id } = await graph(`${process.env.IG_USER_ID}/media`, { image_url: plan.story, media_type: "STORIES" });
  return publish(id);
}

async function checkUrl(u) {
  try {
    const r = await fetch(u, { method: "HEAD" });
    const type = r.headers.get("content-type") || "";
    return { ok: r.ok && type.startsWith("image/jpeg"), text: `${r.status} ${type}` };
  } catch (e) {
    return { ok: false, text: `unreachable (${e.message})` };
  }
}

async function pickStory(candidates) {
  for (const u of candidates) {
    const c = await checkUrl(u);
    console.log(`  Story option: ${u}  -> ${c.text}`);
    if (c.ok) return u;
  }
  return null;
}

// ---------- main ----------

async function main() {
  const args = process.argv.slice(2);
  const dry = args.includes("--dry-run");
  const files = args.filter((a) => !a.startsWith("--"));
  if (!files.length) {
    console.log("No post files given. Nothing to do.");
    return;
  }
  if (!dry && (!process.env.IG_USER_ID || !process.env.IG_ACCESS_TOKEN)) {
    throw new Error("IG_USER_ID and IG_ACCESS_TOKEN must be set");
  }

  let failed = false;
  for (const file of files) {
    console.log(`\n=== ${file}`);
    let plan;
    try {
      plan = buildPlan(readFileSync(file, "utf8"), file);
    } catch (e) {
      console.log(`Skipped: could not read ${file} (${e.message})`);
      continue;
    }
    if (plan.skip) {
      console.log(`Skipped: ${plan.skip}`);
      continue;
    }
    if (plan.problems.length) {
      console.log(`Not posted:\n - ${plan.problems.join("\n - ")}`);
      failed = true;
      continue;
    }
    console.log(`Title: ${plan.title}`);
    console.log(`Photos (${plan.photos.length}):`);
    let badPhoto = false;
    for (const p of plan.photos) {
      const c = await checkUrl(p);
      console.log(`  ${p}  -> ${c.text}`);
      if (!c.ok) {
        console.log("  This photo isn't reachable as a JPEG.");
        badPhoto = true;
      }
    }
    plan.story = plan.stories.length ? await pickStory(plan.stories) : null;
    console.log(`Story: ${plan.story || (plan.stories.length ? "none worked, skipping the Story" : "off")}`);
    console.log(`Caption (${plan.caption.length} chars):\n${plan.caption}`);
    if (badPhoto) {
      console.log("\nNot posted: fix the photo link(s) above first.");
      failed = true;
      continue;
    }
    if (dry) {
      console.log("\nDry run: nothing was posted. Everything checks out.");
      continue;
    }
    try {
      const feedId = await postFeed(plan);
      console.log(`Feed post published: ${feedId}`);
      if (plan.story) {
        const storyId = await postStory(plan);
        console.log(`Story published: ${storyId} (add the link sticker by hand if you want one)`);
      }
    } catch (e) {
      console.error(`FAILED: ${e.message}`);
      failed = true;
    }
  }
  if (failed) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
