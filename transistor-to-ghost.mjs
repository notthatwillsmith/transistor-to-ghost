#!/usr/bin/env node
// transistor-to-ghost — watch Transistor RSS feeds and post new episodes to Ghost
// in the format the Signal theme expects:
//
//   • Ghost audio card pointing at the Transistor MP3 (nothing uploaded to Ghost)
//   • show notes from the episode description
//   • tags from the episode's categories/keywords, plus your own, plus #audio
//   • a code card labelled `chapters`  (from <podcast:chapters>)
//   • a code card labelled `vtt`       (from <podcast:transcript>)
//   • feature image = the episode's YouTube thumbnail (found by matching the title
//     against your channel's videos), excerpt and original publish date
//
// Early access: if a feed has a "privateUrl" (your subscriber feed), new episodes there
// become members-only posts with show notes but no audio, chapters or transcript. When
// the same episode reaches the public feed, that post gets the public MP3, chapters,
// transcript and YouTube thumbnail, the #audio tag, and is switched to public.
//
// If chapters, a transcript or the YouTube video show up after the episode was posted
// (Transistor transcription can lag; the video may go up later), the Ghost post is
// updated when they appear. Until the video is found, the Transistor episode art is used.
//
// Requirements: Node 18+. No npm packages.
//
// Usage:
//   node transistor-to-ghost.mjs                 keep running, check every pollMinutes
//   node transistor-to-ghost.mjs --once          check once and exit (for cron)
//   node transistor-to-ghost.mjs --dry-run       show what would be posted for the newest
//                                                episode of each feed; changes nothing
//   node transistor-to-ghost.mjs --post-latest   post the newest episode as a DRAFT (test)
//   node transistor-to-ghost.mjs --backfill      on first run, post every episode in the
//                                                feed instead of only future ones
//   --config <path>                              config file (default: transistor-to-ghost.config.json)

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

// ---------------------------------------------------------------- options

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const CONFIG_PATH = path.resolve(opt('--config', 'transistor-to-ghost.config.json'));
const ONCE = flag('--once');
const DRY_RUN = flag('--dry-run');
const POST_LATEST = flag('--post-latest');
const BACKFILL = flag('--backfill');

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}

async function loadConfig() {
  const raw = JSON.parse(await fs.readFile(CONFIG_PATH, 'utf8'));
  const cfg = {
    // The integration's "API URL" (usually your public site address). A pasted
    // admin URL like https://yoursite.com/ghost/ is trimmed back to the site.
    ghostUrl: (process.env.GHOST_URL || raw.ghostUrl || '')
      .trim()
      .replace(/[#?].*$/, '')
      .replace(/\/+$/, '')
      .replace(/\/ghost(\/api\/admin)?$/i, ''),
    ghostAdminKey: process.env.GHOST_ADMIN_KEY || raw.ghostAdminKey || '',
    status: raw.status === 'draft' ? 'draft' : 'published',
    pollMinutes: Number(raw.pollMinutes) || 15,
    extrasWaitDays: raw.extrasWaitDays ?? 3,
    featureImage: raw.featureImage !== false,
    audioTag: raw.audioTag ?? '#audio',
    earlyAccessVisibility: raw.earlyAccessVisibility || 'members', // or "paid"
    publicDate: raw.publicDate === 'early' ? 'early' : 'public',
    feeds: (raw.feeds || []).map((f) => (typeof f === 'string' ? { url: f } : f)),
    statePath: path.resolve(path.dirname(CONFIG_PATH), raw.stateFile || 'transistor-to-ghost.state.json'),
  };
  if (!cfg.feeds.length) throw new Error('No feeds in config.');
  if (!DRY_RUN && (!cfg.ghostUrl || !cfg.ghostAdminKey)) {
    throw new Error('Set ghostUrl and ghostAdminKey in the config (or GHOST_URL / GHOST_ADMIN_KEY).');
  }
  return cfg;
}

// ---------------------------------------------------------------- state

async function loadState(p) {
  try {
    return JSON.parse(await fs.readFile(p, 'utf8'));
  } catch {
    return { feeds: {} };
  }
}

async function saveState(p, state) {
  const tmp = `${p}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(state, null, 2));
  await fs.rename(tmp, p);
}

// ---------------------------------------------------------------- RSS parsing

function entities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k === 'amp') return '&';
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k === 'quot') return '"';
    if (k === 'apos') return "'";
    const n = k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(n) ? String.fromCodePoint(n) : m;
  });
}

// Text content of an element: CDATA kept as-is, everything else entity-decoded.
function textOf(s) {
  let out = '';
  let last = 0;
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
  let m;
  while ((m = re.exec(s))) {
    out += entities(s.slice(last, m.index)) + m[1];
    last = re.lastIndex;
  }
  return (out + entities(s.slice(last))).trim();
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function tagText(xml, name) {
  const m = xml.match(new RegExp(`<${esc(name)}(?:\\s[^>]*)?>([\\s\\S]*?)</${esc(name)}>`, 'i'));
  return m ? textOf(m[1]) : '';
}

function tagTexts(xml, name) {
  const re = new RegExp(`<${esc(name)}(?:\\s[^>]*)?>([\\s\\S]*?)</${esc(name)}>`, 'gi');
  return [...xml.matchAll(re)].map((m) => textOf(m[1])).filter(Boolean);
}

function parseAttrs(s) {
  const o = {};
  for (const m of s.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) o[m[1]] = entities(m[2] ?? m[3]);
  return o;
}

function tagAttrs(xml, name) {
  const re = new RegExp(`<${esc(name)}(\\s[^>]*?)?/?>`, 'gi');
  return [...xml.matchAll(re)].map((m) => parseAttrs(m[1] || ''));
}

function stripHtml(html) {
  return entities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------- chapter lists in show notes
//
// Show notes often repeat the chapters as a timestamp list ("00:00 Intro", "(12:30) Topic",
// "Topic - 1:02:05"), as <br>-separated lines, separate paragraphs, or a <ul>/<ol>.
// Signal shows chapters in their own tab, so the list is taken out of the show notes
// (along with a "Chapters:"/"Timestamps:" heading right above it). If the feed has no
// chapters file, the list from the notes is used for the chapters card instead.

const TS = String.raw`(?:\d{1,2}:)?\d{1,2}:\d{2}`;
const TS_LEAD = new RegExp(String.raw`^[\[(]?\s*(${TS})\s*[\])]?\s*(?:[-–—:|.)]\s*)?(\S.*)$`);
const TS_TRAIL = new RegExp(String.raw`^(\S.*?)\s*[-–—:|]?\s*[\[(]?(${TS})[\])]?$`);
const CHAPTER_HEADING = /^(?:episode\s+)?(?:chapters?|chapter markers|timestamps?|time\s*stamps?|time\s*codes?|in this episode)\s*:?$/i;

const lineText = (html) => entities(html.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

function tsSeconds(ts) {
  return ts.split(':').reduce((a, p) => a * 60 + Number(p), 0);
}

function chapterLine(html) {
  const t = lineText(html);
  let m = t.match(TS_LEAD);
  if (m) return { start: tsSeconds(m[1]), title: m[2].trim() };
  m = t.match(TS_TRAIL);
  if (m) return { start: tsSeconds(m[2]), title: m[1].trim() };
  return null;
}

function splitChaptersFromNotes(html) {
  if (!html) return { html: '', chapters: [] };

  // Top-level blocks, and the text between them (kept untouched).
  const blockRe = /<(p|div|ul|ol|h[1-6]|blockquote)\b[^>]*>[\s\S]*?<\/\1>/gi;
  const blocks = [];
  let last = 0;
  let m;
  while ((m = blockRe.exec(html))) {
    if (m.index > last) blocks.push({ raw: html.slice(last, m.index) });
    const tag = m[1].toLowerCase();
    const open = m[0].match(/^<[^>]+>/)[0];
    const inner = m[0].slice(open.length, -`</${tag}>`.length);
    const lines =
      tag === 'ul' || tag === 'ol'
        ? [...inner.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map((x) => x[1])
        : inner.split(/<br\s*\/?>/i);
    blocks.push({ tag, open, lines: lines.map((l) => ({ html: l, keep: true })) });
    last = blockRe.lastIndex;
  }
  if (last < html.length) blocks.push({ raw: html.slice(last) });
  if (!blocks.some((b) => b.lines)) {
    // Plain text / bare <br> notes with no block elements.
    blocks.length = 0;
    blocks.push({ tag: '', open: '', lines: html.split(/<br\s*\/?>|\n/i).map((l) => ({ html: l, keep: true })) });
  }

  // Flatten into one list of lines so a run can span several paragraphs.
  const flat = [];
  for (const b of blocks) {
    if (b.raw !== undefined) {
      if (b.raw.trim()) flat.push(null); // real content between blocks breaks a run
      continue;
    }
    for (const l of b.lines) flat.push(l);
  }

  const chapters = [];
  let i = 0;
  while (i < flat.length) {
    if (!flat[i] || !chapterLine(flat[i].html)) {
      i++;
      continue;
    }
    // Collect a run of chapter lines (blank lines inside the run are allowed).
    const run = [];
    let j = i;
    while (j < flat.length && flat[j] && (chapterLine(flat[j].html) || !lineText(flat[j].html))) {
      run.push(flat[j]);
      j++;
    }
    const hits = run.filter((l) => chapterLine(l.html));
    if (hits.length >= 2) {
      for (const l of run) l.keep = false;
      for (const l of hits) chapters.push(chapterLine(l.html));
      // Drop a "Chapters:" style heading just above the list.
      let k = i - 1;
      while (k >= 0 && flat[k] && !lineText(flat[k].html)) k--;
      if (k >= 0 && flat[k] && CHAPTER_HEADING.test(lineText(flat[k].html))) {
        for (let x = k; x < i; x++) flat[x].keep = false;
      }
    }
    i = j;
  }

  if (!chapters.length) return { html, chapters: [] };

  // Rebuild, dropping emptied blocks and tidying leftover <br>s.
  const out = blocks
    .map((b) => {
      if (b.raw !== undefined) return b.raw;
      const kept = b.lines.filter((l) => l.keep).map((l) => l.html);
      if (!kept.some((l) => lineText(l) || /<img|<iframe/i.test(l))) return '';
      if (b.tag === 'ul' || b.tag === 'ol') return `${b.open}${kept.map((l) => `<li>${l}</li>`).join('')}</${b.tag}>`;
      const joined = kept
        .join('<br>')
        .replace(/^(?:\s*<br>)+|(?:<br>\s*)+$/g, '')
        .replace(/(?:<br>\s*){3,}/g, '<br><br>');
      return b.tag ? `${b.open}${joined}</${b.tag}>` : joined;
    })
    .join('');
  chapters.sort((a, b) => a.start - b.start);
  return { html: out, chapters };
}

// Remove any line of the show notes whose text or link contains one of the given
// phrases (case-insensitive). Transistor's own support link (the "★ Support this
// podcast ★" link, marked rel="payment") is always removed.
// A "line" is a paragraph, a list item, a <br>-separated line inside a block, or a
// <br>-separated line of loose text between blocks (where Transistor appends the link).
function removeMatchingLines(html, phrases) {
  if (!html) return html;
  const pats = (phrases || []).map((p) => String(p).toLowerCase().trim()).filter(Boolean);
  const hit = (line) => {
    if (/<a\b[^>]*\brel\s*=\s*["'][^"']*\bpayment\b/i.test(line)) return true;
    if (!pats.length) return false;
    const links = [...line.matchAll(/(?:href|title)\s*=\s*["']([^"']+)["']/gi)].map((m) => entities(m[1]));
    const hay = `${lineText(line)} ${links.join(' ')}`.toLowerCase();
    return pats.some((p) => hay.includes(p));
  };
  const clean = (lines) =>
    lines
      .filter((l) => !hit(l))
      .join('<br>')
      .replace(/^(?:\s*<br\s*\/?>)+|(?:<br\s*\/?>\s*)+$/gi, '')
      .replace(/(?:<br\s*\/?>\s*){3,}/gi, '<br><br>');

  const block = (whole, tag, attrs, inner) => {
    const list = /^(ul|ol)$/i.test(tag);
    const lines = list ? [...inner.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map((m) => m[1]) : inner.split(/<br\s*\/?>/i);
    if (!lines.some(hit)) return whole;
    const kept = list ? lines.filter((l) => !hit(l)).map((l) => `<li>${l}</li>`).join('') : clean(lines);
    return lineText(kept) || /<img|<iframe/i.test(kept) ? `<${tag}${attrs}>${kept}</${tag}>` : '';
  };
  const loose = (text) => {
    const lines = text.split(/<br\s*\/?>/i);
    return lines.some(hit) ? clean(lines) : text;
  };

  const re = /<(p|div|blockquote|ul|ol|h[1-6])\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(html))) {
    out += loose(html.slice(last, m.index)) + block(...m);
    last = re.lastIndex;
  }
  return (out + loose(html.slice(last))).trim();
}

// First paragraph of the show notes, as plain text. Handles <p> paragraphs and
// Transistor-style <div> notes where paragraphs are separated by blank lines (<br><br>).
function firstParagraph(html) {
  if (!html) return '';
  const blocks = [...html.matchAll(/<(p|div|blockquote)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map((m) => m[2]);
  if (!blocks.length) blocks.push(html);
  for (const inner of blocks) {
    for (const chunk of inner.split(/(?:<br\s*\/?>\s*){2,}/i)) {
      const text = lineText(chunk.replace(/<br\s*\/?>/gi, ' '));
      if (text) return text;
    }
  }
  return '';
}

function formatChapters(list) {
  if (!list.length) return '';
  const long = list.some((c) => c.start >= 3600);
  return list.map((c) => `${chapterTs(c.start, long)} ${c.title.replace(/\s+/g, ' ').trim()}`).join('\n');
}

function parseFeed(xml, feed = {}) {
  const items = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  return items
    .map((it) => {
      const enclosure = tagAttrs(it, 'enclosure')[0] || {};
      const rawNotes = tagText(it, 'content:encoded') || tagText(it, 'description');
      const notes = splitChaptersFromNotes(removeMatchingLines(rawNotes, feed.removeFromNotes));
      const html = notes.html;
      // Excerpt: first paragraph of the show notes; the feed's subtitle/summary only if the notes are empty.
      const summary =
        firstParagraph(html) || tagText(it, 'itunes:subtitle') || stripHtml(tagText(it, 'itunes:summary'));
      const keywords = tagText(it, 'itunes:keywords')
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean);
      return {
        guid: tagText(it, 'guid') || enclosure.url,
        link: tagText(it, 'link'),
        title: tagText(it, 'title') || tagText(it, 'itunes:title'),
        pubDate: tagText(it, 'pubDate'),
        audioUrl: enclosure.url,
        audioType: enclosure.type || 'audio/mpeg',
        duration: parseDuration(tagText(it, 'itunes:duration')),
        html,
        summary,
        image: (tagAttrs(it, 'itunes:image')[0] || {}).href || '',
        tags: [...tagTexts(it, 'category'), ...keywords],
        youtubeId: findYoutubeId(html),
        episodeNumber: tagText(it, 'itunes:episode'),
        season: tagText(it, 'itunes:season'),
        notesChapters: notes.chapters,
        chaptersUrl: (tagAttrs(it, 'podcast:chapters')[0] || {}).url || '',
        transcripts: tagAttrs(it, 'podcast:transcript').filter((t) => t.url),
      };
    })
    .filter((e) => e.guid && e.audioUrl);
}

function parseDuration(s) {
  if (!s) return 0;
  if (/^\d+$/.test(s)) return Number(s);
  return s.split(':').reduce((acc, p) => acc * 60 + Number(p || 0), 0) || 0;
}

// ---------------------------------------------------------------- chapters & transcripts

async function fetchText(url) {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(60000),
    headers: { 'User-Agent': 'transistor-to-ghost/1.0' },
  });
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return res.text();
}

const pad = (n, w = 2) => String(n).padStart(w, '0');

function chapterTs(sec, long) {
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return long ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function vttTs(sec) {
  const ms = Math.round(Number(sec || 0) * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms % 1000, 3)}`;
}

// Chapters file from the feed if there is one; otherwise the timestamp list that was
// taken out of the show notes.
async function getChapters(ep) {
  if (ep.chaptersUrl) {
    try {
      const json = JSON.parse(await fetchText(ep.chaptersUrl));
      const list = (json.chapters || [])
        .filter((c) => c && c.toc !== false && typeof c.startTime === 'number' && c.title)
        .map((c) => ({ start: c.startTime, title: String(c.title) }))
        .sort((a, b) => a.start - b.start);
      if (list.length) return formatChapters(list);
    } catch (e) {
      if (!ep.notesChapters?.length) throw e;
      log(`  ! chapters file for "${ep.title}": ${e.message}; using the list from the show notes`);
    }
  }
  return formatChapters(ep.notesChapters || []);
}

const norm = (s) => s.replace(/^﻿/, '').replace(/\r\n?/g, '\n').trim();

function cleanVtt(s) {
  s = norm(s);
  if (!s.startsWith('WEBVTT')) s = `WEBVTT\n\n${s}`;
  return `${s}\n`;
}

function srtToVtt(s) {
  const blocks = norm(s)
    .split(/\n{2,}/)
    .map((b) => {
      let lines = b.split('\n');
      if (/^\d+$/.test(lines[0].trim()) && lines[1]?.includes('-->')) lines = lines.slice(1);
      if (lines[0]?.includes('-->')) lines[0] = lines[0].replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
      return lines.join('\n').trim();
    })
    .filter(Boolean);
  return `WEBVTT\n\n${blocks.join('\n\n')}\n`;
}

// Podcasting 2.0 JSON transcript -> VTT. Word-level segments are merged into
// readable cues (same speaker, up to ~8 seconds or a sentence end).
function jsonToVtt(json) {
  const segs = (json.segments || []).filter((s) => s && s.body != null);
  const cues = [];
  let cur = null;
  for (const s of segs) {
    const start = Number(s.startTime) || 0;
    const end = Number(s.endTime ?? s.startTime) || start;
    const speaker = s.speaker || '';
    const body = String(s.body).trim();
    if (!body) continue;
    if (cur && cur.speaker === speaker && end - cur.start <= 8 && !/[.?!]$/.test(cur.text)) {
      cur.text += ` ${body}`;
      cur.end = end;
    } else {
      if (cur) cues.push(cur);
      cur = { start, end, speaker, text: body };
    }
  }
  if (cur) cues.push(cur);
  const out = cues.map(
    (c) => `${vttTs(c.start)} --> ${vttTs(Math.max(c.end, c.start))}\n${c.speaker ? `${c.speaker}: ` : ''}${c.text}`
  );
  return `WEBVTT\n\n${out.join('\n\n')}\n`;
}

async function getTranscript(ep) {
  const kind = (t) => {
    const type = (t.type || '').toLowerCase();
    const url = t.url.toLowerCase().split('?')[0];
    if (type.includes('vtt') || url.endsWith('.vtt')) return 'vtt';
    if (type.includes('srt') || type.includes('subrip') || url.endsWith('.srt')) return 'srt';
    if (type.includes('json') || url.endsWith('.json')) return 'json';
    return '';
  };
  for (const want of ['vtt', 'srt', 'json']) {
    const t = ep.transcripts.find((x) => kind(x) === want);
    if (!t) continue;
    const body = await fetchText(t.url);
    if (want === 'vtt') return cleanVtt(body);
    if (want === 'srt') return srtToVtt(body);
    return jsonToVtt(JSON.parse(body));
  }
  return '';
}

// ---------------------------------------------------------------- YouTube thumbnail

const YT_ID =
  /(?:youtube\.com\/(?:watch\?(?:[^"'\s<>]*?&(?:amp;)?)?v=|live\/|shorts\/|embed\/)|youtu\.be\/)([\w-]{11})/i;

function findYoutubeId(html) {
  const m = (html || '').match(YT_ID);
  return m ? m[1] : '';
}

// Accepts a channel ID (UC…), a playlist ID, or a full YouTube feed URL.
// Channel IDs use the channel's "videos only" playlist so Shorts are ignored.
function youtubeFeedUrl(v) {
  if (!v) return '';
  if (/^https?:\/\//.test(v)) return v;
  if (/^UC[\w-]{22}$/.test(v)) return `https://www.youtube.com/feeds/videos.xml?playlist_id=UULF${v.slice(2)}`;
  if (/^(PL|UU|OL)[\w-]+$/.test(v)) return `https://www.youtube.com/feeds/videos.xml?playlist_id=${v}`;
  return `https://www.youtube.com/feeds/videos.xml?channel_id=${v}`;
}

function parseYoutubeFeed(xml) {
  return (xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [])
    .map((e) => ({ id: tagText(e, 'yt:videoId'), title: tagText(e, 'title'), published: tagText(e, 'published') }))
    .filter((v) => v.id);
}

function youtubeVideos(feed, cache) {
  const url = youtubeFeedUrl(feed.youtube);
  if (!url) return Promise.resolve([]);
  if (!cache.has(url)) {
    cache.set(
      url,
      fetchText(url)
        .then(parseYoutubeFeed)
        .catch((e) => {
          log(`  ! YouTube feed ${url}: ${e.message}`);
          return [];
        })
    );
  }
  return cache.get(url);
}

const normTitle = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

// Versions of a title to compare: the whole thing, without an "Ep 12:" / "#12 -" prefix,
// and each part split on | – — or " - " (so "Title | My Show" also yields "Title").
function titleVariants(t) {
  const noNum = String(t || '').replace(/^\s*(?:(?:ep(?:isode)?|e)\.?\s*#?\s*\d+|#\d+)\s*[:.\-–—|]?\s*/i, '');
  const parts = noNum.split(/\s*[|–—]\s*|\s+-\s+/);
  return [...new Set([t, noNum, ...parts].map(normTitle).filter((s) => s.length >= 8))];
}

function titlesMatch(a, b) {
  const va = titleVariants(a);
  const vb = titleVariants(b);
  for (const x of va) {
    for (const y of vb) {
      if (x === y) return true;
      const [short, long] = x.length < y.length ? [x, y] : [y, x];
      if (short.length >= 12 && ` ${long} `.includes(` ${short} `)) return true;
    }
  }
  const ta = new Set(normTitle(a).split(' '));
  const tb = new Set(normTitle(b).split(' '));
  const shared = [...ta].filter((w) => tb.has(w)).length;
  return shared / Math.max(ta.size, tb.size) >= 0.8;
}

// With a YouTube channel configured: the video whose title matches the episode
// (published within 14 days of it), or a video from the show notes that's on the
// channel. Without one: the first YouTube link in the show notes.
async function findVideo(ep, feed, cache) {
  if (!feed.youtube) return ep.youtubeId;
  const videos = await youtubeVideos(feed, cache);
  const epTime = new Date(ep.pubDate).getTime();
  const close = (v) => {
    const t = new Date(v.published).getTime();
    return Number.isNaN(t) || Number.isNaN(epTime) || Math.abs(t - epTime) <= 14 * 86400000;
  };
  const byTitle = videos.find((v) => close(v) && titlesMatch(v.title, ep.title));
  if (byTitle) return byTitle.id;
  if (ep.youtubeId && videos.some((v) => v.id === ep.youtubeId)) return ep.youtubeId;
  return '';
}

// Highest-resolution thumbnail that exists (maxres isn't generated for every video).
async function youtubeThumb(id) {
  const max = `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`;
  try {
    const r = await fetch(max, { method: 'HEAD', signal: AbortSignal.timeout(15000) });
    if (r.ok) return max;
  } catch {}
  return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}

// ---------------------------------------------------------------- Ghost Admin API

function ghostToken(key) {
  const [id, secret] = key.split(':');
  if (!id || !secret) throw new Error('Ghost Admin API key must look like "id:secret".');
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'HS256', typ: 'JWT', kid: id });
  const body = b64({ iat: now, exp: now + 300, aud: '/admin/' });
  const sig = crypto.createHmac('sha256', Buffer.from(secret, 'hex')).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

function makeGhost(cfg) {
  return async function ghost(method, p, data) {
    const res = await fetch(`${cfg.ghostUrl}/ghost/api/admin/${p}`, {
      method,
      signal: AbortSignal.timeout(60000),
      headers: {
        Authorization: `Ghost ${ghostToken(cfg.ghostAdminKey)}`,
        'Accept-Version': 'v5.0',
        'Content-Type': 'application/json',
      },
      body: data ? JSON.stringify(data) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Ghost ${method} ${p} -> ${res.status}: ${JSON.stringify(json.errors || json)}`);
    return json;
  };
}

const audioNode = (ep) => ({
  type: 'audio',
  version: 1,
  src: ep.audioUrl,
  title: ep.title,
  duration: ep.duration || 0,
  mimeType: ep.audioType || 'audio/mpeg',
  thumbnailSrc: '',
  thumbnailWidth: null,
  thumbnailHeight: null,
});

const codeNode = (language, code) => ({ type: 'codeblock', version: 1, language, code, caption: '' });

function excerpt(s) {
  if (!s) return null;
  if (s.length <= 300) return s;
  const cut = s.slice(0, 299);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 200 ? cut.lastIndexOf(' ') : 299)}…`;
}

function tagList(ep, feed, cfg, early = false) {
  const seen = new Set();
  const out = [];
  for (const t of [...(feed.tags || []), ...(feed.useEpisodeTags === false ? [] : ep.tags), early ? '' : cfg.audioTag]) {
    const name = String(t || '').trim().slice(0, 191);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({ name });
  }
  return out;
}

function validDate(s) {
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

// The Ghost slug for an episode: the last part of its <link> in the feed, so
// https://example.com/episodes/episode-0007 gives "episode-0007". Empty when the feed
// has no per-episode link, or when the feed sets "slugFromLink": false.
function slugFor(ep, feed) {
  if (feed.slugFromLink === false || !ep.link) return '';
  let path;
  try {
    path = new URL(ep.link).pathname;
  } catch {
    return '';
  }
  const last = path.split('/').filter(Boolean).pop() || '';
  return decodeURIComponent(last)
    .toLowerCase()
    .replace(/\.html?$/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 185);
}

function warnSlug(wanted, got, title) {
  if (wanted && got && got !== wanted) {
    log(`  ! "${title}" got the address "${got}" instead of "${wanted}": another Ghost post already uses "${wanted}". Change or delete that post, then set this post's URL to "${wanted}" in Ghost.`);
  }
}

// Step 1: create a draft from the show-notes HTML (Ghost converts it to editable paragraphs).
async function createDraft(ghost, ep, feed, cfg, extras, opts = {}) {
  const post = {
    title: ep.title,
    status: 'draft',
    html: ep.html || '<p></p>',
    custom_excerpt: excerpt(ep.summary),
    tags: tagList(ep, feed, cfg, !!opts.early),
    published_at: validDate(ep.pubDate),
  };
  // YouTube thumbnail if the video is up; otherwise the Transistor episode art for now.
  const image = extras.thumbnail || (cfg.featureImage ? ep.image : '');
  if (image) post.feature_image = image;
  // Always explicit: otherwise Ghost applies the site's "default post access" setting,
  // which may be members-only.
  post.visibility = opts.visibility || 'public';
  if (opts.slug) post.slug = opts.slug;
  const { posts } = await ghost('POST', 'posts/?source=html', { posts: [post] });
  warnSlug(opts.slug, posts[0].slug, ep.title);
  return { postId: posts[0].id, featureImage: image || null };
}

// Step 2 (also used later for late chapters/transcripts): make sure the audio card,
// chapters and transcript are in the post, and publish it the first time through.
async function completePost(ghost, postId, ep, extras, publishAs, rec, more = {}) {
  const { posts } = await ghost('GET', `posts/${postId}/?formats=lexical&include=tags`);
  const post = posts[0];
  const doc = post.lexical
    ? JSON.parse(post.lexical)
    : { root: { children: [], direction: null, format: '', indent: 0, type: 'root', version: 1 } };
  const kids = doc.root.children;
  let changed = false;

  if (!kids.some((n) => n.type === 'audio')) {
    kids.unshift(audioNode(ep));
    changed = true;
  }
  const hasCode = (lang) => kids.some((n) => n.type === 'codeblock' && (n.language || '').toLowerCase() === lang);
  if (extras.chapters && !hasCode('chapters')) {
    kids.push(codeNode('chapters', extras.chapters));
    changed = true;
  }
  if (extras.transcript && !hasCode('vtt')) {
    kids.push(codeNode('vtt', extras.transcript));
    changed = true;
  }

  const update = { updated_at: post.updated_at };
  if (changed) update.lexical = JSON.stringify(doc);
  if (publishAs && post.status !== publishAs) update.status = publishAs;
  // Used when an early-access post goes public.
  if (more.visibility && post.visibility !== more.visibility) update.visibility = more.visibility;
  if (more.published_at) update.published_at = more.published_at;
  if (more.slug && post.slug !== more.slug) update.slug = more.slug;
  if (more.addTag && !(post.tags || []).some((t) => t.name.toLowerCase() === more.addTag.toLowerCase())) {
    update.tags = [...(post.tags || []).map((t) => (t.id ? { id: t.id } : { name: t.name })), { name: more.addTag }];
  }

  // Swap in the YouTube thumbnail, unless someone has changed the image by hand since we set it.
  let youtube = !!rec.youtube;
  if (extras.thumbnail) {
    if (post.feature_image === extras.thumbnail) youtube = true;
    else if (!post.feature_image || post.feature_image === rec.featureImage) {
      update.feature_image = extras.thumbnail;
      youtube = true;
    } else {
      youtube = true; // image was replaced manually; leave it alone and stop checking
    }
  }

  let saved = post;
  if (Object.keys(update).length > 1) saved = (await ghost('PUT', `posts/${postId}/`, { posts: [update] })).posts[0];
  if (update.slug) warnSlug(update.slug, saved.slug, post.title);
  return {
    chapters: hasCode('chapters') || !!extras.chapters,
    transcript: hasCode('vtt') || !!extras.transcript,
    youtube,
    thumbnailSet: !!update.feature_image,
    slugChanged: !!update.slug && saved.slug === update.slug,
    oldSlug: post.slug,
    slug: saved.slug,
    visibilityChanged: !!update.visibility,
    oldVisibility: post.visibility,
    status: update.status || post.status,
  };
}

// ---------------------------------------------------------------- main loop

async function getExtras(ep, feed, ytCache) {
  const extras = { chapters: '', transcript: '', thumbnail: '' };
  try {
    const id = await findVideo(ep, feed, ytCache);
    if (id) extras.thumbnail = await youtubeThumb(id);
  } catch (e) {
    log(`  ! YouTube lookup for "${ep.title}": ${e.message}`);
  }
  try {
    extras.chapters = await getChapters(ep);
  } catch (e) {
    log(`  ! chapters for "${ep.title}": ${e.message}`);
  }
  try {
    extras.transcript = await getTranscript(ep);
  } catch (e) {
    log(`  ! transcript for "${ep.title}": ${e.message}`);
  }
  return extras;
}

// For --dry-run: what the state file says about the newest public episode, what its
// Ghost post(s) look like right now, and what --once would do with it.
async function diagnose(cfg, feed, ep) {
  const state = await loadState(cfg.statePath);
  const ghost = cfg.ghostUrl && cfg.ghostAdminKey ? makeGhost(cfg) : null;
  const look = async (id) => {
    if (!ghost) return `post ${id} (add ghostUrl/ghostAdminKey to check it in Ghost)`;
    try {
      const { posts } = await ghost('GET', `posts/${id}/`);
      return `post ${id}: ${posts[0].status}, ${posts[0].visibility}, "${posts[0].title}"`;
    } catch (e) {
      return /-> 404/.test(e.message) ? `post ${id}: deleted in Ghost` : `post ${id}: couldn't check (${e.message})`;
    }
  };

  const pubRec = state.feeds[feed.url]?.episodes?.[ep.guid];
  const early = feed.privateUrl
    ? Object.values(state.feeds[feed.privateUrl]?.episodes || {}).filter(
        (r) => r.postId && sameEpisode(r, ep, feed.matchByEpisodeNumber)
      )
    : [];
  const earlyInfo = [];
  for (const r of early) earlyInfo.push(`${await look(r.postId)}${r.promotedTo ? ' (already handled)' : ' (waiting to go public)'}`);
  const waiting = early.find((r) => !r.promotedTo);

  let next;
  if (!state.feeds[feed.url]) next = 'first run: will only note the existing episodes, not post them';
  else if (!pubRec || pubRec.skipped) {
    if (waiting) next = `make early-access post ${waiting.postId} public and add the audio, chapters, transcript and thumbnail`;
    else if (!pubRec) next = 'create a new public post';
    else next = 'nothing: this episode was already in the feed when the script first ran (use --post-latest to post it as a test draft)';
  } else {
    const fixes = [];
    if (pubRec.visibilitySet === undefined) fixes.push("make it public if it isn't (it may have picked up Ghost's default post access)");
    if (!pubRec.slugSet && slugFor(ep, feed)) fixes.push(`set its URL to "${slugFor(ep, feed)}" to match the feed`);
    next = fixes.length
      ? `update Ghost post ${pubRec.postId}: ${fixes.join('; ')}`
      : `nothing new: already handled as Ghost post ${pubRec.postId}`;
    if (waiting && waiting.postId !== pubRec.postId) {
      next += `. A separate early-access post ${waiting.postId} also exists for this episode; you can delete it in Ghost`;
    }
  }

  return {
    state_file: cfg.statePath,
    public_feed_record: pubRec
      ? pubRec.skipped
        ? 'marked as already handled (was in the feed on first run)'
        : await look(pubRec.postId)
      : '(not seen yet)',
    early_access_posts: earlyInfo.length ? earlyInfo : '(none recorded)',
    "what --once would do": next,
  };
}

async function dryRun(cfg) {
  for (const feed of cfg.feeds) {
    const eps = parseFeed(await fetchText(feed.url), feed);
    if (feed.privateUrl) {
      const priv = parseFeed(await fetchText(feed.privateUrl), feed);
      const ep = priv[0];
      log(`Subscriber feed: ${priv.length} episodes`);
      if (ep) {
        const pub = eps.find((p) => sameEpisode(ep, p, feed.matchByEpisodeNumber));
        const out = { newest_subscriber_episode: ep.title };
        if (pub) {
          out.already_public_as = pub.title;
          out.note = 'already public, so no members-only post is needed; see the public episode below';
        } else {
          out.not_public_yet = 'would be posted members-only now:';
          out.early_post = {
            visibility: cfg.earlyAccessVisibility,
            published_at: validDate(ep.pubDate),
            feature_image: cfg.featureImage ? ep.image || null : null,
            tags: tagList(ep, feed, cfg, true).map((t) => t.name),
            excerpt: excerpt(ep.summary),
            audio_chapters_transcript: 'added when the episode appears in the public feed',
          };
        }
        console.log(JSON.stringify(out, null, 2));
      }
    }
    log(`${feed.url}: ${eps.length} episodes in feed`);
    const ep = eps[0];
    if (!ep) continue;
    const extras = await getExtras(ep, feed, new Map());
    console.log(
      JSON.stringify(
        {
          title: ep.title,
          ghost_slug: slugFor(ep, feed) ? `${slugFor(ep, feed)}  (from ${ep.link})` : '(none: Ghost will make one from the title)',
          published_at: validDate(ep.pubDate),
          audio: ep.audioUrl,
          feature_image: extras.thumbnail
            ? `${extras.thumbnail}  (YouTube)`
            : `${cfg.featureImage && ep.image ? `${ep.image}  (Transistor art, ` : '(none yet, '}no matching YouTube video found${
                feed.youtube ? '' : ' and no youtube channel set for this feed'
              })`,
          tags: tagList(ep, feed, cfg).map((t) => t.name),
          excerpt: excerpt(ep.summary),
          show_notes_html: `${ep.html.slice(0, 300)}${ep.html.length > 300 ? '…' : ''}`,
          chapters: extras.chapters || '(none in feed)',
          transcript: extras.transcript
            ? `${extras.transcript.split('\n').slice(0, 8).join('\n')}\n… (${extras.transcript.length} chars)`
            : '(none in feed)',
          status_in_ghost: await diagnose(cfg, feed, ep),
        },
        null,
        2
      )
    );
  }
}

// ---------------------------------------------------------------- early access (subscriber feed)

// Is a subscriber-feed episode the same as a public-feed episode? Same GUID or matching
// titles. Episode numbers are only used if the feed sets "matchByEpisodeNumber": true,
// because subscriber feeds often number episodes differently (bonus episodes shift the
// count), and then the same number can belong to two different episodes.
// The public release must come after the early one (allowing for clock/timezone slop).
function sameEpisode(early, pub, byNumber = false) {
  if (early.guid && early.guid === pub.guid) return true;
  const e = new Date(early.pubDate).getTime();
  const p = new Date(pub.pubDate).getTime();
  if (!Number.isNaN(e) && !Number.isNaN(p) && (p < e - 2 * 86400000 || p > e + 180 * 86400000)) return false;
  if (titlesMatch(early.title, pub.title)) return true;
  return (
    byNumber &&
    !!early.episodeNumber &&
    early.episodeNumber === pub.episodeNumber &&
    (early.season || '') === (pub.season || '')
  );
}

async function postExists(ghost, id) {
  try {
    await ghost('GET', `posts/${id}/`);
    return true;
  } catch (e) {
    if (/-> 404/.test(e.message)) return false;
    throw e;
  }
}

async function setStatus(ghost, postId, status) {
  const { posts } = await ghost('GET', `posts/${postId}/`);
  if (posts[0].status !== status) {
    await ghost('PUT', `posts/${postId}/`, { posts: [{ updated_at: posts[0].updated_at, status }] });
  }
}

function feedState(state, url, eps, label) {
  let fstate = state.feeds[url];
  if (!fstate) {
    fstate = state.feeds[url] = { episodes: {} };
    if (!BACKFILL) {
      // First time we see this feed: remember what's already there so we only post new episodes.
      for (const ep of eps) fstate.episodes[ep.guid] = { skipped: true, title: ep.title };
      log(`${label}: first run, ${eps.length} existing episodes marked as already handled`);
    }
  }
  return fstate;
}

// New episodes in the subscriber feed become members-only posts: show notes, title,
// excerpt, tags and episode art, but no audio, chapters or transcript.
async function handleEarlyAccess(cfg, state, ghost, feed, publicEps) {
  let eps;
  try {
    eps = parseFeed(await fetchText(feed.privateUrl), feed);
  } catch (e) {
    log(`! couldn't read the subscriber feed for ${feed.url}: ${e.message}`);
    return state.feeds[feed.privateUrl] || null;
  }
  const pstate = feedState(state, feed.privateUrl, eps, `${feed.url} (subscriber feed)`);

  for (const ep of [...eps].reverse()) {
    if (pstate.episodes[ep.guid]) continue;
    if (publicEps.some((p) => sameEpisode(ep, p, feed.matchByEpisodeNumber))) {
      pstate.episodes[ep.guid] = { skipped: true, title: ep.title }; // already public; the public feed handles it
      continue;
    }
    try {
      log(`Early-access episode: "${ep.title}"`);
      const image = cfg.featureImage ? ep.image : '';
      const created = await createDraft(ghost, ep, feed, cfg, { thumbnail: '' }, {
        early: true,
        visibility: cfg.earlyAccessVisibility,
      });
      pstate.episodes[ep.guid] = {
        title: ep.title,
        guid: ep.guid,
        episodeNumber: ep.episodeNumber,
        season: ep.season,
        pubDate: ep.pubDate,
        postId: created.postId,
        featureImage: created.featureImage ?? (image || null),
        postedAt: Date.now(),
      };
      await saveState(cfg.statePath, state);
      await setStatus(ghost, created.postId, cfg.status);
      log(`  -> ${cfg.earlyAccessVisibility}-only Ghost post ${created.postId} (${cfg.status})`);
    } catch (e) {
      log(`! early-access "${ep.title}": ${e.message}`);
    }
    await saveState(cfg.statePath, state);
  }
  return pstate;
}

async function runOnce(cfg, state, ghost) {
  const waitMs = cfg.extrasWaitDays * 86400000;
  const ytCache = new Map(); // fetch each YouTube feed at most once per check

  for (const feed of cfg.feeds) {
    let eps;
    try {
      eps = parseFeed(await fetchText(feed.url), feed);
    } catch (e) {
      log(`! couldn't read ${feed.url}: ${e.message}`);
      continue;
    }

    const fstate = feedState(state, feed.url, eps, feed.url);
    const pstate = feed.privateUrl && !POST_LATEST ? await handleEarlyAccess(cfg, state, ghost, feed, eps) : null;

    let todo = [...eps].reverse(); // oldest first
    if (POST_LATEST) todo = eps.slice(0, 1);

    for (const ep of todo) {
      let rec = fstate.episodes[ep.guid];

      // An episode marked as handled in the public feed that still has a members-only
      // early-access post waiting (e.g. the public release arrived while the matching
      // was off): treat it as new so that post is opened up instead of left members-only.
      if (rec?.skipped && feed.privateUrl && state.feeds[feed.privateUrl]) {
        const waiting = Object.values(state.feeds[feed.privateUrl].episodes).find(
          (r) => r.postId && !r.promotedTo && sameEpisode(r, ep, feed.matchByEpisodeNumber)
        );
        if (waiting) {
          let exists = false;
          try {
            exists = await postExists(ghost, waiting.postId);
          } catch (e) {
            log(`! "${ep.title}": ${e.message}`);
            continue;
          }
          if (!exists) {
            waiting.promotedTo = '(post deleted in Ghost)';
          } else if (POST_LATEST) {
            log(`"${ep.title}" has a members-only early-access post (${waiting.postId}); run with --once to make it public`);
            continue;
          } else {
            log(`"${ep.title}" is public but its early-access post ${waiting.postId} isn't yet; fixing`);
            rec = fstate.episodes[ep.guid] = undefined;
          }
        }
      }
      if (POST_LATEST && rec?.skipped) rec = fstate.episodes[ep.guid] = undefined;
      if (POST_LATEST && rec?.postId) {
        log(`"${ep.title}" was already posted (Ghost post ${rec.postId}); not posting again`);
        continue;
      }
      if (rec?.skipped) continue;

      const isNew = !rec;
      if (!isNew && rec.complete) {
        // Already posted. Only come back while the episode is recent, if the feed now has
        // chapters/transcript we haven't added, or the YouTube video may have appeared.
        const missing =
          (!rec.chapters && ep.chaptersUrl) ||
          (!rec.transcript && ep.transcripts.length) ||
          (!rec.youtube && (feed.youtube || ep.youtubeId));
        // Posts made before visibility was set explicitly may have picked up Ghost's
        // members-only default; check each of those once.
        if (rec.visibilitySet === undefined) rec.needsVisibility = true;
        const needsSlug = !!slugFor(ep, feed) && !rec.slugSet;
        if (!rec.needsVisibility && !needsSlug && (!missing || Date.now() - rec.postedAt > waitMs)) continue;
      }

      try {
        const extras = await getExtras(ep, feed, ytCache);
        let more = {};
        if (isNew) {
          // Was this episode already posted early for subscribers? Then open that post up.
          let early = null;
          if (pstate) {
            for (const r of Object.values(pstate.episodes)) {
              if (!r.postId || r.promotedTo || !sameEpisode(r, ep, feed.matchByEpisodeNumber)) continue;
              if (await postExists(ghost, r.postId)) early = r;
              else r.promotedTo = '(post deleted in Ghost)';
              break;
            }
          }
          if (early) {
            log(`Now public: "${ep.title}" (early-access post ${early.postId})`);
            early.promotedTo = ep.guid;
            rec = fstate.episodes[ep.guid] = {
              title: ep.title,
              postId: early.postId,
              featureImage: early.featureImage,
              postedAt: Date.now(),
              complete: false,
              fromEarlyAccess: early.guid,
            };
          } else {
            log(`New episode: "${ep.title}"`);
            const created = await createDraft(ghost, ep, feed, cfg, extras, { slug: slugFor(ep, feed) });
            rec = fstate.episodes[ep.guid] = {
              title: ep.title,
              postId: created.postId,
              featureImage: created.featureImage,
              postedAt: Date.now(),
              complete: false,
              slugSet: true, // set when the post was created
            };
          }
          await saveState(cfg.statePath, state); // never create the same post twice
        }
        if (!rec.complete || rec.needsVisibility) more.visibility = 'public';
        if (rec.fromEarlyAccess && !rec.complete) {
          more = {
            visibility: 'public',
            addTag: cfg.audioTag,
            published_at: cfg.publicDate === 'public' ? validDate(ep.pubDate) : undefined,
          };
        }
        if (!rec.slugSet && slugFor(ep, feed)) more.slug = slugFor(ep, feed);
        const publishAs = rec.complete ? null : POST_LATEST ? 'draft' : cfg.status;
        const had = { chapters: rec.chapters, transcript: rec.transcript, youtube: rec.youtube };
        const res = await completePost(ghost, rec.postId, ep, extras, publishAs, rec, more);
        if (rec.needsVisibility && res.visibilityChanged) log(`Made "${ep.title}" public (it was ${res.oldVisibility})`);
        Object.assign(rec, { complete: true, chapters: res.chapters, transcript: res.transcript, youtube: res.youtube });
        rec.visibilitySet = true;
        if (res.slugChanged && !isNew && !rec.fromEarlyAccess) log(`Changed the address of "${ep.title}" from "${res.oldSlug}" to "${res.slug}"`);
        rec.slugSet = true;
        delete rec.needsVisibility;
        if (res.thumbnailSet) rec.featureImage = extras.thumbnail;
        if (isNew) {
          log(
            `  -> Ghost post ${rec.postId} (${res.status}); chapters: ${res.chapters ? 'yes' : 'not yet'}, transcript: ${
              res.transcript ? 'yes' : 'not yet'
            }, YouTube thumbnail: ${extras.thumbnail ? 'yes' : 'not yet'}`
          );
        } else {
          if (res.chapters && !had.chapters) log(`Added chapters to "${ep.title}"`);
          if (res.transcript && !had.transcript) log(`Added transcript to "${ep.title}"`);
          if (res.thumbnailSet) log(`Set YouTube thumbnail on "${ep.title}"`);
        }
      } catch (e) {
        log(`! "${ep.title}": ${e.message}`);
      }
      await saveState(cfg.statePath, state);
    }
    await saveState(cfg.statePath, state);
  }
}

async function main() {
  const cfg = await loadConfig();
  if (DRY_RUN) return dryRun(cfg);

  const state = await loadState(cfg.statePath);
  const ghost = makeGhost(cfg);

  for (;;) {
    await runOnce(cfg, state, ghost);
    if (ONCE || POST_LATEST) break;
    await new Promise((r) => setTimeout(r, cfg.pollMinutes * 60000));
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
