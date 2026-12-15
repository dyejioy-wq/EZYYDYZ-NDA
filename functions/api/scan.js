const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const LINK_RE = /(?:https?:\/\/|www\.)[^\s"'<>()[\]]+|(?:alight\.link|alightcreative\.com)\/[^\s"'<>()[\]]+/gi;

function extractLinks(text, source) {
  const results = [];
  for (let raw of (String(text || "").match(LINK_RE) || [])) {
    raw = raw.replace(/[.,;:!?]+$/, "");
    const link = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    if (!/alight\.link|alightcreative\.com/i.test(link)) continue;
    results.push({ url: link, source });
  }
  return results;
}

async function safeJson(response) {
  const text = await response.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

async function resolveVideo(input) {
  const response = await fetch(input, {
    redirect: "follow",
    headers: { "User-Agent": UA, "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8" }
  });
  const finalUrl = response.url || input;
  const html = await response.text();
  const id = finalUrl.match(/\/video\/(\d+)/)?.[1] || input.match(/\/video\/(\d+)/)?.[1];
  if (!id) throw new Error("ID video tidak ditemukan. Gunakan tautan video TikTok, bukan tautan profil.");

  let caption = "";
  let author = "";
  const match = html.match(/<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/);
  if (match) {
    try {
      const data = JSON.parse(match[1]);
      const item = data?.__DEFAULT_SCOPE__?.["webapp.video-detail"]?.itemInfo?.itemStruct;
      caption = item?.desc || "";
      author = item?.author?.uniqueId || "";
    } catch {}
  }
  if (!caption) {
    try {
      const oembed = await fetch(`https://www.tiktok.com/oembed?url=${encodeURIComponent(finalUrl)}`, { headers: { "User-Agent": UA } });
      const data = await safeJson(oembed);
      caption = data?.title || "";
      author = data?.author_unique_id || author;
    } catch {}
  }
  return { id, finalUrl, caption, author };
}

async function getComments(video, maxComments, includeReplies) {
  const collected = [];
  let cursor = 0;
  let hasMore = true;
  let blocked = false;
  while (hasMore && collected.length < maxComments) {
    const endpoint = `https://www.tiktok.com/api/comment/list/?aid=1988&aweme_id=${video.id}&count=50&cursor=${cursor}`;
    let response;
    try {
      response = await fetch(endpoint, { headers: { "User-Agent": UA, Referer: video.finalUrl, Accept: "application/json, text/plain, */*" } });
    } catch {
      blocked = true; break;
    }
    const data = await safeJson(response);
    if (!response.ok || !data || !Array.isArray(data.comments)) { blocked = true; break; }
    const list = data.comments;
    if (!list.length) break;
    for (const comment of list) {
      collected.push({ kind: "Komentar", user: comment.user?.unique_id || "", text: comment.text || "" });
      if (includeReplies && comment.reply_comment_total > 0 && collected.length < maxComments) {
        let replyCursor = 0;
        let replyMore = true;
        while (replyMore && collected.length < maxComments) {
          const replyUrl = `https://www.tiktok.com/api/comment/list/reply/?aid=1988&item_id=${video.id}&comment_id=${comment.cid}&count=50&cursor=${replyCursor}`;
          let replyResponse;
          try { replyResponse = await fetch(replyUrl, { headers: { "User-Agent": UA, Referer: video.finalUrl, Accept: "application/json, text/plain, */*" } }); }
          catch { blocked = true; break; }
          const replyData = await safeJson(replyResponse);
          if (!replyResponse.ok || !replyData || !Array.isArray(replyData.comments)) { blocked = true; break; }
          for (const reply of replyData.comments) {
            collected.push({ kind: "Balasan", user: reply.user?.unique_id || "", text: reply.text || "" });
            if (collected.length >= maxComments) break;
          }
          replyMore = replyData.has_more === 1;
          replyCursor = replyData.cursor ?? replyCursor + replyData.comments.length;
          if (!replyData.comments.length) break;
          await sleep(150);
        }
      }
      if (collected.length >= maxComments) break;
    }
    hasMore = data.has_more === 1;
    cursor = data.cursor ?? cursor + list.length;
    if (!list.length) break;
    await sleep(200);
  }
  return { comments: collected, blocked };
}

export async function onRequestPost({ request }) {
  try {
    let body;
    try { body = await request.json(); }
    catch { return json({ error: "Isi permintaan bukan JSON yang valid." }, 400); }

    const input = String(body?.url || "").trim();
    let parsed;
    try { parsed = new URL(input); } catch { return json({ error: "Masukkan tautan video TikTok yang valid." }, 400); }
    if (!/(^|\.)tiktok\.com$/i.test(parsed.hostname)) return json({ error: "Tautan harus berasal dari TikTok." }, 400);

    const maxComments = Math.max(1, Math.min(Number(body.maxComments) || 2000, 2000));
    const includeReplies = body.includeReplies !== false;
    const video = await resolveVideo(input);
    const { comments, blocked } = await getComments(video, maxComments, includeReplies);

    const found = new Map();
    const add = (text, source) => {
      for (const item of extractLinks(text, source)) {
        const key = item.url.toLowerCase();
        if (!found.has(key)) found.set(key, { url: item.url, sources: [] });
        found.get(key).sources.push(source);
      }
    };
    add(video.caption, { kind: "Caption", user: video.author, text: video.caption });
    for (const comment of comments) add(comment.text, comment);

    const results = [...found.values()];
    let warning = null;
    if (blocked) warning = "TikTok membatasi akses komentar dari server. Caption tetap dipindai; hasil komentar mungkin tidak lengkap. Coba lagi nanti atau gunakan integrasi API TikTok resmi yang memiliki izin.";
    else if (!comments.length) warning = "Tidak ada komentar yang dapat dibaca. Komentar mungkin dinonaktifkan atau TikTok tidak mengirimkan data komentar.";

    return json({ ok: true, videoId: video.id, author: video.author, caption: video.caption, commentsScanned: comments.length, results, warning });
  } catch (error) {
    return json({ error: error?.message || "Terjadi kesalahan saat memproses video." }, 502);
  }
}

export async function onRequestGet() {
  return json({ status: "online", endpoint: "/api/scan", method: "POST" });
}
