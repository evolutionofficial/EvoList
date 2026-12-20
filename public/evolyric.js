/* EvoList -> EvoLyric link (one way: EvoList songs go INTO the user's EvoLyric library, nothing comes back).
 * - Same Supabase project and same Google account as EvoLyric, so the songs land in the user's own library.
 * - Lyrics come from LRCLIB (free, no key, CORS allowed), searched by title + artist.
 * - Writes are additive only: new songs / categories / song_categories rows. Nothing is updated or deleted.
 * The URL and the publishable key below are public by design (same as EvoLyric's config.js); access is enforced by RLS.
 * Uses globals of index.html: S, ui, $, esc, save, render, toast, songCats.
 */
(function () {
  "use strict";
  var CFG = {
    URL: "https://lbebaykxuucpiowrzezf.supabase.co",
    KEY: "sb_publishable_YRoSRIHbRhXyLvDFBSZ0yg_DD58W4Xo",
    LRC: "https://lrclib.net/api",
    APP: "https://evolyric.com"
  };
  var sb = null, user = null, lastErr = "";

  /* ---------- Supabase ---------- */
  function initClient() {
    if (sb || !window.supabase) return sb;
    try {
      sb = window.supabase.createClient(CFG.URL, CFG.KEY, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: "pkce" }
      });
      sb.auth.getSession().then(function (r) { user = r.data && r.data.session ? r.data.session.user : null; paintAcc(); if (user) syncSoon(300); });
      sb.auth.onAuthStateChange(function (ev, ses) { var was = user; user = ses ? ses.user : null; paintAcc(); if (user && (!was || ev === "SIGNED_IN")) syncSoon(300); });
    } catch (e) { sb = null; }
    return sb;
  }
  function login() {
    if (!initClient()) return toast("Tidak bisa memuat login");
    sb.auth.signInWithOAuth({ provider: "google", options: { redirectTo: location.origin + "/", queryParams: { prompt: "select_account" } } })
      .then(function (r) { if (r.error) toast("Login gagal: " + r.error.message); });
  }
  function logout() { if (sb) sb.auth.signOut().then(function () { user = null; paintAcc(); }); }

  /* ---------- helpers ---------- */
  var KEYMAP = { fis: "F#", cis: "C#", gis: "G#", dis: "D#", ais: "A#", es: "Eb", des: "Db", as: "Ab", bes: "Bb", ges: "Gb" };
  function cleanKey(k) {
    k = String(k || "").trim(); if (!k) return "";
    var m = /^([A-Ga-g])(is|es|s|#|b)?(m)?$/.exec(k.replace(/\s+/g, ""));
    if (!m) return "";
    var root = m[1].toUpperCase(), acc = (m[2] || "").toLowerCase(), minor = m[3] ? "m" : "";
    if (acc === "#" || acc === "b") return root + acc + minor;
    if (acc === "is") return root + "#" + minor;
    if (acc === "es" || acc === "s") return root + "b" + minor;
    return root + minor;
  }
  function norm(t) {
    return String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/\s*[(\[][^)\]]*[)\]]/g, " ").replace(/\s+-\s+.*$/, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  }
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = new Uint8Array(16); crypto.getRandomValues(b); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    var h = Array.prototype.map.call(b, function (x) { return (x + 256).toString(16).slice(1); }).join("");
    return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
  }
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  /* ---------- LRCLIB ---------- */
  function lyrText(r) {
    var t = r.plainLyrics || (r.syncedLyrics || "").replace(/^\s*\[\d+:\d+(?:[.:]\d+)?\]\s?/gm, "");
    return String(t || "").replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }
  function titleScore(r, title) {
    var a = norm(r.trackName), b = norm(title);
    if (!a || !b) return 0;
    if (a === b) return 3;
    if ((a + " ").indexOf(b + " ") === 0 || (b + " ").indexOf(a + " ") === 0) return 2;
    return 0;
  }
  function artistScore(r, artist) {
    var q = norm(artist);
    if (!q || q === "") return 1;
    var A = norm(r.artistName).split(" "), B = q.split(" ").filter(Boolean);
    if (!B.length) return 1;
    return B.filter(function (w) { return A.indexOf(w) >= 0; }).length / B.length;
  }
  var VAR = /\b(live|remix|acoustic|akustik|unplugged|remaster(?:ed)?|cover|karaoke|demo|edit|radio|instrumental)\b/i;
  function pick(list, title, artist) {
    var out = [], seen = {};
    (Array.isArray(list) ? list : []).forEach(function (r, i) {
      if (!r || r.instrumental) return;
      var ly = lyrText(r); if (!ly) return;
      var ts = titleScore(r, title); if (ts < 2) return;
      var as = artistScore(r, artist);
      var sig = norm(ly).slice(0, 400); if (seen[sig]) return; seen[sig] = 1;
      var v = VAR.exec((r.trackName || "") + " " + (r.albumName || ""));
      out.push({ id: r.id, title: String(r.trackName || "").trim(), artist: String(r.artistName || "").trim(), album: String(r.albumName || "").trim(),
        variant: v ? v[1].toLowerCase() : "", lyrics: ly, synced: !r.plainLyrics, ts: ts, as: as, i: i,
        score: ts * 2 + as * 3 - (v ? 1 : 0) - (!r.plainLyrics ? 0.3 : 0) });
    });
    return out.sort(function (x, y) { return y.score - x.score || x.i - y.i; }).slice(0, 8);
  }
  function lrcGet(params) {
    var ac = new AbortController(), to = setTimeout(function () { ac.abort(); }, 8000);
    return fetch(CFG.LRC + "/search?" + new URLSearchParams(params), { signal: ac.signal, credentials: "omit" })
      .then(function (r) { if (!r.ok) throw new Error("LRCLIB " + r.status); return r.json(); })
      .finally(function () { clearTimeout(to); });
  }
  /* strict: only results whose artist also matches (used when sending in bulk) */
  async function lrcFind(title, artist, strict) {
    if (navigator.onLine === false) return { state: "offline", items: [] };
    var known = norm(artist) && norm(artist) !== "",
      qs = [];
    if (known) qs.push({ track_name: title, artist_name: artist });
    qs.push({ q: (known ? artist + " " : "") + title });
    if (known) qs.push({ track_name: title });
    try {
      for (var i = 0; i < qs.length; i++) {
        var items = pick(await lrcGet(qs[i]), title, artist);
        if (strict) items = items.filter(function (x) { return x.as >= 0.5; });
        if (items.length) return { state: "ok", items: items };
      }
      return { state: "none", items: [] };
    } catch (e) { return { state: navigator.onLine === false ? "offline" : "error", items: [] }; }
  }

  /* ---------- cloud writes (additive only) ---------- */
  async function needUser() {
    initClient();
    if (!sb) throw new Error("login");
    var r = await sb.auth.getSession();
    user = r.data && r.data.session ? r.data.session.user : null;
    if (!user) throw new Error("login");
    return user;
  }
  async function pageAll(table, cols) {
    var out = [], from = 0;
    for (;;) {
      var r = await sb.from(table).select(cols).eq("user_id", user.id).order("id").range(from, from + 999);
      if (r.error) throw r.error;
      out = out.concat(r.data || []);
      if (!r.data || r.data.length < 1000) break;
      from += 1000;
    }
    return out;
  }
  function isDup(set, title, artist) {
    var t = norm(title), a = norm(artist), list = set[t];
    if (!list) return false;
    return list.some(function (x) { return !a || !x || x === a; });
  }
  function addSet(set, title, artist) { var t = norm(title); (set[t] = set[t] || []).push(norm(artist)); }
  async function loadSets() {
    var songs = await pageAll("songs", "id,title,artist");
    var set = {}; songs.forEach(function (s) { addSet(set, s.title, s.artist); });
    var cats = await pageAll("categories", "id,name");
    var cmap = {}; cats.forEach(function (c) { cmap[String(c.name || "").trim().toLowerCase()] = c.id; });
    return { set: set, cmap: cmap };
  }
  async function catId(ctx, name) {
    var k = String(name).trim().toLowerCase();
    if (ctx.cmap[k]) return ctx.cmap[k];
    var id = uuid(), now = new Date().toISOString();
    var r = await sb.from("categories").insert({ id: id, user_id: user.id, local_id: "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: name, app_data: {}, updated_at: now });
    if (r.error) throw r.error;
    ctx.cmap[k] = id; return id;
  }
  async function insertSong(ctx, s, lyrics) {
    var now = Date.now(), id = uuid();
    var row = {
      id: id, user_id: user.id, local_id: "s" + now + Math.random().toString(36).slice(2, 5),
      title: s.title, artist: s.artist && s.artist !== "?" ? s.artist : "", lyrics: lyrics || "",
      app_data: { key: cleanKey(s.key), colors: {}, speed: 5, font: 32, fav: false, cr: now, md: now },
      updated_at: new Date(now).toISOString()
    };
    var r = await sb.from("songs").insert(row);
    if (r.error) throw r.error;
    var names = songCats(s);
    if (names.length) {
      var ids = []; for (var i = 0; i < names.length; i++) ids.push(await catId(ctx, names[i]));
      var rr = await sb.from("song_categories").insert(ids.map(function (c) { return { song_id: id, category_id: c }; }));
      if (rr.error) throw rr.error;
    }
    addSet(ctx.set, row.title, row.artist);
    ctx.lastLocal = row.local_id;
    return id;
  }

  /* ---------- sync with EvoLyric: match songs by title + artist, read lyrics + annotations (read-only; never copies EvoLyric songs into EvoList) ---------- */
  var EVC_K = "evolist.evc", EVS_K = "evolist.evsync", EVP_K = "evolist.evpend";
  function evcGet() { try { return JSON.parse(localStorage.getItem(EVC_K) || "{}"); } catch (e) { return {}; } }
  function evcPut(o) { try { localStorage.setItem(EVC_K, JSON.stringify(o)); } catch (e) { toast("Penyimpanan perangkat penuh, lirik EvoLyric tidak bisa disimpan offline"); } }
  var syncing = false;
  async function syncEvl(silent) {
    if (syncing) return; syncing = true;
    var b = $("#bEvl"); if (b) { b.disabled = true; b.classList.add("busy"); }
    try {
      await needUser();
      var rows = await pageAll("songs", "id,local_id,title,artist,updated_at");
      var idx = {}; rows.forEach(function (r) { var k = norm(r.title); (idx[k] = idx[k] || []).push(r); });
      var cache = evcGet(), want = [], same = 0, lost = 0, flagged = 0;
      R.lists.forEach(function (l) {
        l.songs.forEach(function (s) {
          var a = norm(s.artist === "?" ? "" : s.artist), c = idx[norm(s.title)] || [], hit = null;
          if (c.length) hit = a ? (c.find(function (x) { return norm(x.artist) === a; }) || c.find(function (x) { return !norm(x.artist); })) : c[0];
          if (hit) {
            if (!s.evl || s.evlId !== hit.local_id) { s.evl = true; s.evlId = hit.local_id; flagged++; }
            var ce = cache[s.id];
            if (!ce || ce.u !== hit.updated_at || ce.lid !== hit.local_id) want.push({ s: s, hit: hit }); else same++;
          } else if (s.evl) { delete s.evl; delete s.evlId; delete cache[s.id]; lost++; }
        });
      });
      for (var i = 0; i < want.length; i += 40) {
        var part = want.slice(i, i + 40), ids = part.map(function (w) { return w.hit.id; });
        var r = await sb.from("songs").select("id,lyrics,app_data,updated_at").in("id", ids);
        if (r.error) throw r.error;
        var byId = {}; (r.data || []).forEach(function (x) { byId[x.id] = x; });
        part.forEach(function (w) {
          var x = byId[w.hit.id]; if (!x) return;
          var ad = x.app_data || {};
          cache[w.s.id] = { lid: w.hit.local_id, u: x.updated_at, lyr: x.lyrics || "", col: ad.colors || {}, ann: (ad.ann || []).filter(function (a) { return a && a.k !== "i"; }) };
        });
      }
      evcPut(cache); save(); render();
      try { localStorage.setItem(EVS_K, String(Date.now())); localStorage.removeItem(EVP_K); } catch (e) {}
      var tot = 0; R.lists.forEach(function (l) { l.songs.forEach(function (s) { if (s.evl) tot++; }); });
      if (!silent || want.length || lost) toast(tot + " lagu cocok dengan EvoLyric" + (want.length ? ", " + want.length + " diperbarui" : "") + (lost ? ", " + lost + " tidak ditemukan lagi" : ""));
      if ($("#dLyr").open && cur && cache[cur.id]) showEvl(cache[cur.id], true);
      var m = $("#evMsg"); if (m) m.textContent = "Terakhir: " + new Date().toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" }) + " — " + tot + " lagu cocok.";
    } catch (e) {
      if (String(e && e.message) === "login") { if (!silent) { toast("Masuk dulu dengan Google"); try { $("#bAcc").click(); } catch (_) {} } }
      else if (!silent) toast("Sync gagal: " + ((e && e.message) || e));
    } finally { syncing = false; var b2 = $("#bEvl"); if (b2) { b2.disabled = false; b2.classList.remove("busy"); } }
  }

  /* ----- EvoLyric lyric rendering (port of EvoLyric's own: sections, colours, highlights, notes, annotations) ----- */
  var NOTE_RE = /^\s*\{n((?:\|[a-z]=[^|:{}]*)*):(.*)\}\s*$/, NOTE_DEF = { s: "2", w: "r", f: "", c: "w", a: "c", i: "", x: "" };
  var NS = { "1": .45, "2": .6, "3": .8, "4": 1 }, NW = { l: 300, r: 400, b: 700 };
  var NF = { "": "inherit", s: "Georgia,'Times New Roman',serif", m: "ui-monospace,Menlo,Consolas,monospace", h: "'Bradley Hand','Segoe Print','Marker Felt','Comic Sans MS',cursive" };
  var NC = { a: "#f0a04b", s: "#6ab0ff", r: "#ff7a7a", g: "#4ade80", w: "#f3ece3", p: "#c084fc" }, NA = { l: "left", c: "center", r: "right" };
  var ANC = { o: "#f0a04b", r: "#ff5a5a", y: "#ffd23f", g: "#4ade80", b: "#6ab0ff", w: "#f3ece3" };
  var HC = { r: "rgba(255,69,58,.45)", o: "rgba(255,149,0,.5)", y: "rgba(255,214,10,.45)", g: "rgba(48,209,88,.4)", b: "rgba(10,132,255,.45)", i: "rgba(94,92,230,.5)", v: "rgba(191,90,242,.5)" };
  var LC = { intro: "#fb923c", verse: "#4da3ff", "pre-chorus": "#c084fc", chorus: "#ff5d5d", interlude: "#7c83ff", bridge: "#4ade80", coda: "#2dd4bf", "sing along": "#f472b6", "free style": "#a3e635", male: "#38bdf8", female: "#fb7185", "male 1": "#38bdf8", "male 2": "#e8a15a", "female 1": "#ff7eb6", "female 2": "#c4a5ff", all: "#ffd23f", "vocal 1": "#38bdf8", "vocal 2": "#ff7eb6", "vocal 3": "#c4a5ff", "vocal 4": "#e8a15a", "vocal 5": "#ffd23f", medley: "#e879f9", rit: "#fbbf24", rall: "#f59e0b", "post-chorus": "#fb7185", instrumental: "#22d3ee", solo: "#facc15", rap: "#f97316", drop: "#e879f9", outro: "#14b8a6", harmony: "#4ade80", choir: "#ff5d5d", "a cappella": "#fde68a", "sing-along": "#f472b6", "call & response": "#34d399", "ad-libs": "#fdba74", improvisation: "#bef264", scat: "#67e8f9", whistle: "#d9f99d", scream: "#ef4444", whisper: "#c4b5fd", spoken: "#cbd5e1", "break": "#94a3b8", "rit.": "#fbbf24", "rall.": "#f59e0b" };
  var isGen = function (lo) { return /^vo[ck]al \d+$/.test(lo) || /^(male|female)( \d+)?$/.test(lo) || lo === "all" || lo === "harmony" || lo === "choir"; };
  var lblColor = function (cols, lo) { lo = lo.replace(/^vokal /, "vocal "); return (cols && cols[lo]) || LC[lo] || LC[lo.replace(/\s*\d+$/, "")] || "#a8a29e"; };
  function mk(tag, cls, txt) { var e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; }
  function noteParse(ln) { var m = NOTE_RE.exec(ln || ""); if (!m) return null; var o = {}; for (var k in NOTE_DEF) o[k] = NOTE_DEF[k]; o.t = m[2]; m[1].split("|").forEach(function (p) { if (p.length >= 3 && p[1] === "=" && p[0] in NOTE_DEF) o[p[0]] = p.slice(2); }); return o; }
  function noteStyle(el, o) {
    var st = el.style; st.fontSize = (NS[o.s] || .6) + "em"; st.fontWeight = NW[o.w] || 400; st.fontFamily = NF[o.f] || "inherit"; st.color = NC[o.c] || NC.w; st.textAlign = NA[o.a] || "center"; st.fontStyle = o.i ? "italic" : "normal";
    if (o.x) { st.border = "1.5px solid currentColor"; st.borderRadius = ".45em"; st.padding = ".12em .7em"; st.display = "table"; st.margin = o.a === "l" ? ".4em auto .4em 0" : o.a === "r" ? ".4em 0 .4em auto" : ".4em auto"; }
    else st.margin = ".35em 0";
  }
  function lineEl(ln, col) {
    var d = mk("div", "el"), re = /\{([roygbiv]):([^{}]*)\}/g, i = 0, m;
    while ((m = re.exec(ln))) { if (m.index > i) d.append(ln.slice(i, m.index)); var k = mk("mark", "", m[2]); k.style.background = HC[m[1]]; d.append(k); i = m.index + m[0].length; }
    if (i < ln.length) d.append(ln.slice(i)); if (!d.childNodes.length) d.textContent = "\u00a0"; if (col) d.style.color = col; return d;
  }
  function buildLines(t, lyr, cols) {
    var le = [], col = "", lastSec = null;
    String(lyr || "").split("\n").forEach(function (ln) {
      var d, add = true, no = noteParse(ln);
      if (no) { d = mk("div", "en", no.t); noteStyle(d, no); lastSec = null; }
      else {
        var m = ln.trim().match(/^\[(.+)\]$/);
        if (m) {
          var n = m[1], lo = n.toLowerCase(), lc = lblColor(cols, lo), g = isGen(lo);
          if (g && lastSec) { d = lastSec; add = false; var tg = mk("span", "gt", n); tg.style.color = lc; d.append(tg); lastSec = null; col = lc; }
          else { d = mk("div", "es", n); d.style.color = lc; col = g ? lc : ""; lastSec = g ? null : d; }
        } else { d = lineEl(ln, col); if (ln.trim()) lastSec = null; }
      }
      if (add) t.append(d); le.push(d);
    });
    return le;
  }
  var SVGNS = "http://www.w3.org/2000/svg", r2 = function (n) { return Math.round(n * 100) / 100; };
  function svgEl(n, a) { var e = document.createElementNS(SVGNS, n); for (var k in a) e.setAttribute(k, a[k]); return e; }
  function chNodes(el) { var w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), a = [], n, o = 0; while ((n = w.nextNode())) { a.push([n, o]); o += n.data.length; } return a; }
  function chRect(el, c) {
    var nodes = chNodes(el);
    for (var i = 0; i < nodes.length; i++) { var nd = nodes[i][0], o = nodes[i][1]; if (c >= o && c < o + nd.data.length) { var r = document.createRange(); r.setStart(nd, c - o); r.setEnd(nd, c - o + 1); var q = r.getClientRects(); return q.length ? q[0] : null; } }
    return null;
  }
  function annCentre(el, c, O) {
    var len = (el.textContent || "").length, r = c >= 0 && len ? chRect(el, Math.min(c, len - 1)) : null, b = r || el.getBoundingClientRect();
    return { x: b.left + b.width / 2 - O.x, y: b.top + b.height / 2 - O.y };
  }
  function annPos(it, t, le, em) {
    var el = le[Math.min(Math.max(it.l | 0, 0), le.length - 1)], tr = t.getBoundingClientRect();
    if (it.ch == null) { var W = t.clientWidth; return { x: it.xe != null ? W / 2 + it.xe * em : (it.x || 0) * W, y: (el ? el.offsetTop : 0) + (it.y || 0) * em }; }
    var c = annCentre(el, it.ch, { x: tr.left, y: tr.top }); return { x: c.x + it.ox * em, y: c.y + it.oy * em };
  }
  function shapeNode(k, x, y, a, b) {
    if (k === "r") return svgEl("rect", { x: Math.min(x, x + a), y: Math.min(y, y + b), width: Math.abs(a), height: Math.abs(b), rx: 3 });
    if (k === "o") return svgEl("ellipse", { cx: x + a / 2, cy: y + b / 2, rx: Math.abs(a) / 2, ry: Math.abs(b) / 2 });
    if (k === "t") return svgEl("polygon", { points: (x + a / 2) + "," + y + " " + (x + a) + "," + (y + b) + " " + x + "," + (y + b) });
    return svgEl("line", { x1: x, y1: y, x2: x + a, y2: y + b });
  }
  var evLE = [], evAnn = [];
  function annDraw() {
    var t = $("#lyTxt"), l = t.querySelector(":scope>.elay"); if (l) l.remove();
    if (!evAnn.length || !evLE.length) return;
    l = mk("div", "elay"); t.append(l);
    var svg = svgEl("svg", { class: "esvg" }); l.append(svg); var em = font;
    evAnn.forEach(function (it) {
      try {
        var p = annPos(it, t, evLE, em), col = ANC[it.c] || ANC.o, sw = Math.max(1, (it.w || .12) * em);
        if (it.k === "x") { var d = mk("div", "eax", it.o && it.o.t); if (it.o) noteStyle(d, it.o); d.style.margin = "0"; d.style.left = p.x + "px"; d.style.top = p.y + "px"; l.append(d); return; }
        var s, at = { fill: "none", stroke: col, "stroke-width": sw, "stroke-linecap": "round", "stroke-linejoin": "round" };
        if (it.k === "p") s = svgEl("path", { d: "M" + r2(p.x) + " " + r2(p.y) + (it.q || []).map(function (q) { return " L" + r2(p.x + q[0] * em) + " " + r2(p.y + q[1] * em); }).join("") });
        else s = shapeNode(it.k, p.x, p.y, (it.a || 0) * em, (it.b || 0) * em);
        for (var q in at) s.setAttribute(q, at[q]); svg.append(s);
      } catch (e) {}
    });
  }
  var annT = 0;
  function annSoon() { clearTimeout(annT); annT = setTimeout(function () { requestAnimationFrame(annDraw); }, 60); }
  function showEvl(ent, keep) {
    var t = $("#lyTxt"), y = $("#lyBody").scrollTop; t.textContent = ""; t.classList.add("evl");
    evLE = buildLines(t, ent.lyr, ent.col); evAnn = ent.ann || [];
    var L = $("#lyBody"); if (keep) { L.scrollTop = y; pos = y; } else { L.scrollTop = 0; pos = 0; }
    requestAnimationFrame(annDraw);
    $("#lyCopy").hidden = false; $("#lySave").hidden = true; $("#lyEdit").hidden = false; $("#lyOpen").hidden = false; $("#lySel").hidden = true; $("#lyGoogle").hidden = true;
    $("#lyEdit").textContent = "Edit di EvoLyric";
    setMsg("Lirik dari EvoLyric-mu. Edit di EvoLyric, lalu kembali ke sini: otomatis diperbarui.", false, true);
    if (!keep) menu(false);
  }
  function evEditUrl(s, play) {
    var q = (play ? "?evm=play&evt=" : "?evt=") + encodeURIComponent(s.title) + (s.artist && s.artist !== "?" ? "&eva=" + encodeURIComponent(s.artist) : "");
    return CFG.APP + "/" + (s.evlId ? "?evedit=" + encodeURIComponent(s.evlId) + "&" + q.slice(1) : q);
  }
  function evPend() { try { localStorage.setItem(EVP_K, String(Date.now())); } catch (e) {} }
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) return;
    var pend = +localStorage.getItem(EVP_K) || 0, last = +localStorage.getItem(EVS_K) || 0;
    if (pend && Date.now() - pend < 6 * 3600e3) syncEvl(true);
  });
  setTimeout(function () {
    try { initClient(); if (sb && Date.now() - (+localStorage.getItem(EVS_K) || 0) > 10 * 60e3) sb.auth.getSession().then(function (r) { if (r.data && r.data.session) { user = r.data.session.user; syncEvl(true); } }); } catch (e) {}
  }, 2500);

  /* ---------- UI ---------- */
  var ICO_USER = '<svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="7" r="3.2"/><path d="M3.8 16.5c.8-3 3.2-4.4 6.2-4.4s5.4 1.4 6.2 4.4"/></svg>';
  var hd = document.querySelector(".hd");
  var bAcc = document.createElement("button");
  bAcc.className = "ic"; bAcc.id = "bAcc"; bAcc.type = "button"; bAcc.setAttribute("aria-label", "Akun dan EvoLyric"); bAcc.innerHTML = ICO_USER;
  hd.insertBefore(bAcc, hd.querySelector("#bCols"));
  function paintAcc() { bAcc.classList.toggle("on", !!user); }

  document.body.insertAdjacentHTML("beforeend", '\
<dialog id="dLyr">\
  <div class="lbar"><button id="lyX" type="button" aria-label="Tutup">✕</button><span id="lyState"></span><button id="lyMore" type="button" aria-label="Menu">⋮</button></div>\
  <div id="lyBody" class="lyr"><h1 id="lyT"></h1><div id="lyA"></div><div id="lyTxt" class="ln"></div><div class="lend"></div></div>\
  <div id="lyHud"><small>Kecepatan</small><b>5</b></div>\
  <div id="lyMenu" hidden>\
    <select id="lySel" aria-label="Versi lirik" hidden></select>\
    <button id="lyCopy" type="button">Salin lirik</button>\
    <button id="lyGoogle" type="button">Cari di Google</button>\
    <button id="lySave" type="button">Simpan ke EvoLyric</button>\
    <button id="lyOpen" type="button">Buka di EvoLyric</button>\
    <button id="lyEdit" class="pri" type="button">Edit di EvoLyric</button>\
    <div id="lyMsg" class="hint"></div>\
  </div>\
</dialog>\
<dialog id="dAcc">\
  <h2>EvoLyric</h2>\
  <div id="acInfo" class="hint" style="margin:0 0 10px"></div>\
  <div class="r" id="acAuth"></div>\
  <div id="acSync" hidden style="margin-top:12px">\
    <div class="opt"><input type="checkbox" id="syOn"><label for="syOn">Sinkron daftar ke akunku (semua perangkat)</label></div>\
    <div class="hint" id="syTxt" style="margin:4px 0 0"></div>\
    <div class="r" style="margin-top:8px"><button id="syNow" type="button">Sinkron sekarang</button></div>\
  </div>\
  <div id="acEvl" style="margin-top:12px"><label>Cocokkan dengan EvoLyric</label>\
    <div class="hint" style="margin:2px 0 8px">Lagu yang judul dan artisnya sama ditandai notasi oranye, dan liriknya (beserta anotasi) bisa dibuka di EvoList. Lagu EvoLyric tidak pernah ditambahkan ke EvoList.</div>\
    <div class="r"><button id="evGo" type="button">Sync EvoLyric</button></div><div class="hint" id="evMsg"></div></div>\
  <div id="acSend" hidden>\
    <label>Kirim lagu ke EvoLyric</label>\
    <div class="opt"><input type="radio" name="sw" id="swSel" value="sel"><label for="swSel">Yang dicentang (<span id="nSelA">0</span>)</label></div>\
    <div class="opt"><input type="radio" name="sw" id="swView" value="view"><label for="swView">Yang tampil sekarang (<span id="nViewA">0</span>)</label></div>\
    <div class="opt"><input type="radio" name="sw" id="swAll" value="all" checked><label for="swAll">Semua lagu (<span id="nAllA">0</span>)</label></div>\
    <div class="opt"><input type="checkbox" id="swLyr" checked><label for="swLyr">Cari liriknya di LRCLIB</label></div>\
    <div class="opt"><input type="checkbox" id="swEmpty"><label for="swEmpty">Kirim juga yang liriknya tidak ketemu (lirik kosong)</label></div>\
    <div class="hint">Hanya menambah lagu baru ke perpustakaanmu. Lagu yang sudah ada di EvoLyric (judul dan artis sama) dilewati. Kategori ikut dibuat atau dipakai kalau namanya sama.</div>\
    <div id="swProg" hidden><div class="bar"><i id="swBar"></i></div><div class="hint" id="swTxt"></div><div class="hint" id="swMiss" style="max-height:140px;overflow:auto"></div></div>\
    <div class="r" style="margin-top:12px;justify-content:flex-end"><button data-close type="button" id="swClose">Tutup</button><button id="swGo" class="pri" type="button">Kirim ke EvoLyric</button></div>\
  </div>\
</dialog>');

  /* ----- one song: stage-style lyric view (same look + gestures as EvoLyric) + save ----- */
  var cur = null, curItems = [], curIdx = 0;
  var SPEED_BONUS = 3, SPEED_SCALE = 0.8, BOOSTV = 30 + SPEED_BONUS, FMIN = 12, FMAX = 120, SPX = 14;
  var speed = 5, font = 32, playing = false, pos = 0, last = 0, raf = 0, boost = 0, bst = 0, wake = null;
  function setMsg(t, bad, quiet) { var e = $("#lyMsg"); e.textContent = t || ""; e.style.color = bad ? "var(--bad)" : ""; if (t && !quiet) menu(true); }
  function menu(on) { $("#lyMenu").hidden = !on; }
  function setFont(v) {
    var nf = Math.max(FMIN, Math.min(FMAX, Math.round(v * 10) / 10)); if (nf === font) return;
    var L = $("#lyBody"), t = $("#lyTxt"), top = t.offsetTop, rl = 80, y = L.scrollTop + rl, old = font;
    font = nf; t.style.fontSize = nf + "px";
    if (y > top) L.scrollTop = top + (y - top) * nf / old - rl;
    pos = L.scrollTop; if (evAnn.length) annSoon();
  }
  function setSpeed(v) { speed = Math.max(1, Math.min(25, v)); $("#lyHud b").textContent = speed; $("#lyHud").style.setProperty("--p", ((speed - 1) / 24).toFixed(3)); }
  function persist() { if (!cur) return; cur.lf = font; cur.lsp = speed; save(); }
  function lockWake(on) {
    try {
      if (on && navigator.wakeLock && !wake) navigator.wakeLock.request("screen").then(function (w) { wake = w; w.addEventListener("release", function () { wake = null; }); }, function () {});
      else if (!on && wake) { wake.release(); wake = null; }
    } catch (e) {}
  }
  function setPlay(on) {
    on = !!on; if (on === playing) return; playing = on;
    $("#lyState").textContent = on ? "▶" : "";
    cancelAnimationFrame(raf);
    if (on) { var L = $("#lyBody"); pos = L.scrollTop; last = 0; raf = requestAnimationFrame(tick); }
    else { $("#lyTxt").style.transform = ""; }
  }
  function tick(t) {
    if (!playing) return;
    if (!last) last = t;
    var L = $("#lyBody"), tx = $("#lyTxt"), dt = Math.min((t - last) / 1000, 0.1); last = t;
    var base = speed + SPEED_BONUS; bst += ((boost ? 1 : 0) - bst) * Math.min(1, dt * 6); if (!boost && bst < 0.01) bst = 0;
    var sp = base + ((boost ? BOOSTV : base) - base) * bst;
    pos += sp * SPEED_SCALE * font * 0.12 * dt;
    var ip = Math.floor(pos); if (L.scrollTop !== ip) L.scrollTop = ip;
    tx.style.transform = "translate3d(0," + (ip - pos).toFixed(3) + "px,0)";
    if (L.scrollTop + L.clientHeight >= L.scrollHeight - 2) { setPlay(false); return; }
    raf = requestAnimationFrame(tick);
  }
  var hudT = 0;
  function hudShow() { clearTimeout(hudT); $("#lyHud").classList.add("on"); }
  function hudHide() { clearTimeout(hudT); hudT = setTimeout(function () { $("#lyHud").classList.remove("on"); }, 420); }
  (function gestures() {
    var Ly = $("#lyBody"), PT = new Map(), G = null;
    var pd = function () { var v = Array.from(PT.values()); return Math.hypot(v[0].x - v[1].x, v[0].y - v[1].y); };
    Ly.addEventListener("scroll", function () { if (playing && Math.abs(Ly.scrollTop - Math.floor(pos)) >= 1.5) { pos = Ly.scrollTop; $("#lyTxt").style.transform = ""; } });
    Ly.addEventListener("pointerdown", function (e) {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      menu(false);
      try { Ly.setPointerCapture(e.pointerId); } catch (_) {}
      PT.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (G) clearTimeout(G.h);
      if (PT.size === 2) { G = { pinch: 1, d0: pd() || 1, f0: font }; return; }
      if (PT.size > 2) return;
      G = { x: e.clientX, y: e.clientY, t: performance.now(), mv: 0, sp: 0, vert: 0, boost: 0 };
      if (playing) G.h = setTimeout(function () { var g = G; if (g && !g.mv && !g.sp && !g.pinch && playing) { g.boost = 1; boost = 1; } }, 1000);
    });
    Ly.addEventListener("pointermove", function (e) {
      var p = PT.get(e.pointerId); if (!p || !G) return; p.x = e.clientX; p.y = e.clientY;
      if (G.pinch) { if (PT.size === 2) setFont(G.f0 * Math.pow(pd() / G.d0, 1.35)); return; }
      var dx = e.clientX - G.x, dy = e.clientY - G.y;
      if (G.sp) { setSpeed(G.s0 + Math.round((e.clientX - G.sx) / SPX)); return; }
      if (Math.hypot(dx, dy) > 12) {
        G.mv = 1; clearTimeout(G.h);
        if (!G.vert && Math.abs(dx) > 1.4 * Math.abs(dy)) { G.sp = 1; G.sx = e.clientX; G.s0 = speed; setSpeed(speed); hudShow(); } else G.vert = 1;
      }
    });
    function end(e, cancel) {
      PT.delete(e.pointerId); if (!G) return;
      if (G.pinch) { if (!PT.size) { persist(); G = null; } return; }
      var g = G; G = null; clearTimeout(g.h);
      if (g.boost) { boost = 0; return; }
      if (g.sp) { hudHide(); persist(); return; }
      if (!cancel && !g.mv && performance.now() - g.t < 600 && $("#lyTxt").classList.contains("evl") && evLE.length) setPlay(!playing);
    }
    Ly.addEventListener("pointerup", function (e) { end(e, false); });
    Ly.addEventListener("pointercancel", function (e) { end(e, true); });
    Ly.addEventListener("touchmove", function (e) { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });
    Ly.addEventListener("contextmenu", function (e) { e.preventDefault(); });
  })();
  function closeLyr() { setPlay(false); lockWake(false); menu(false); persist(); $("#dLyr").close(); }
  $("#lyX").onclick = closeLyr;
  $("#dLyr").addEventListener("cancel", function () { setPlay(false); lockWake(false); });
  $("#lyMore").onclick = function () { menu($("#lyMenu").hidden); };
  function showItem(i) {
    curIdx = i; var it = curItems[i];
    $("#lyTxt").classList.remove("evl"); $("#lyTxt").textContent = it ? it.lyrics : ""; $("#lyEdit").textContent = "Edit di EvoLyric";
    $("#lyCopy").hidden = !it; $("#lySave").hidden = !it; $("#lyEdit").hidden = !it; $("#lyOpen").hidden = !it;
    $("#lyBody").scrollTop = 0; pos = 0;
    if (it) setMsg("Pratinjau dari LRCLIB. Auto-scroll hanya untuk lagu yang sudah ada di EvoLyric: simpan dulu ke EvoLyric." + (it.synced ? " (Lirik ini bertanda waktu, ditampilkan tanpa waktu.)" : ""), false, true);
  }
  async function openLyrics(id) {
    var s = S.songs.find(function (x) { return x.id === id; }); if (!s) return;
    cur = s; curItems = []; setPlay(false);
    font = s.lf || 32; speed = s.lsp || 5; $("#lyTxt").style.fontSize = font + "px"; setSpeed(speed);
    $("#lyT").textContent = s.title; $("#lyA").textContent = s.artist && s.artist !== "?" ? s.artist : "";
    $("#lySel").hidden = true; $("#lyTxt").textContent = "Mencari lirik…"; $("#lyMsg").textContent = ""; menu(false);
    $("#lyCopy").hidden = true; $("#lySave").hidden = true; $("#lyEdit").hidden = true; $("#lyOpen").hidden = true; $("#lyGoogle").hidden = true;
    $("#lyBody").scrollTop = 0; pos = 0;
    $("#dLyr").showModal(); initClient(); lockWake(true);
    var ent = s.evl ? evcGet()[s.id] : null;
    if (ent && ent.lyr != null) { $("#lyTxt").classList.add("evl"); showEvl(ent, false); return; }
    $("#lyTxt").classList.remove("evl"); evLE = []; evAnn = [];
    var r = await lrcFind(s.title, s.artist === "?" ? "" : s.artist, false);
    if (cur !== s) return;
    if (r.state === "ok") {
      curItems = r.items;
      var sel = $("#lySel");
      sel.innerHTML = r.items.map(function (x, i) { return '<option value="' + i + '">' + esc(x.artist + " — " + x.title + (x.variant ? " (" + x.variant + ")" : "")) + "</option>"; }).join("");
      sel.hidden = r.items.length < 2; showItem(0);
    } else {
      $("#lyTxt").textContent = r.state === "none" ? "Lirik tidak ditemukan di LRCLIB." : r.state === "offline" ? "Sedang offline." : "LRCLIB tidak bisa dihubungi. Coba lagi nanti.";
      $("#lyGoogle").hidden = false;
    }
  }
  $("#lySel").onchange = function (e) { showItem(+e.target.value); };
  $("#lyCopy").onclick = function () {
    var t = $("#lyTxt").textContent;
    (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(function () { toast("Tersalin"); }, function () { toast("Gagal menyalin"); });
  };
  $("#lyGoogle").onclick = function () {
    window.open("https://www.google.com/search?q=" + encodeURIComponent("lirik " + cur.title + " " + (cur.artist !== "?" ? cur.artist : "")), "_blank");
  };
  async function saveCur(openAfter, play) {
    var it = curItems[curIdx]; if (!it || !cur) return;
    var b1 = $("#lySave"), b2 = $("#lyEdit"); b1.disabled = b2.disabled = true;
    var win = openAfter ? window.open("", "_blank") : null;
    var done = false, localId = "";
    try {
      await needUser();
      setMsg("Menyimpan…");
      var ctx = await loadSets();
      if (isDup(ctx.set, cur.title, cur.artist === "?" ? "" : cur.artist)) { setMsg("Lagu ini sudah ada di EvoLyric-mu, jadi tidak dibuat lagi."); }
      else { await insertSong(ctx, cur, it.lyrics); localId = ctx.lastLocal || ""; setMsg("Tersimpan di EvoLyric."); }
      cur.evl = true; if (localId) cur.evlId = localId; save(); render(); done = true; evPend();
    } catch (e) {
      if (String(e && e.message) === "login") setMsg("Masuk dulu dengan Google lewat tombol akun di atas, supaya lagunya masuk ke akun EvoLyric-mu.", true);
      else setMsg("Gagal menyimpan: " + ((e && e.message) || e), true);
    } finally { b1.disabled = b2.disabled = false; }
    if (win) { if (done) win.location = evEditUrl(cur, play); else win.close(); }
  }
  $("#lySave").onclick = function () { saveCur(false); };
  $("#lyEdit").onclick = function () {
    if (cur && cur.evl && evcGet()[cur.id]) { evPend(); window.open(evEditUrl(cur), "_blank"); menu(false); return; }
    saveCur(true);
  };
  $("#lyOpen").onclick = function () {
    if (cur && cur.evl && evcGet()[cur.id]) { evPend(); window.open(evEditUrl(cur, true), "_blank"); menu(false); return; }
    saveCur(true, true);
  };
  document.addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("[data-lyr]");
    if (b) openLyrics(b.closest("tr").dataset.id);
  });

  /* ----- account + bulk send ----- */
  function listFor(mode) {
    if (mode === "sel") return S.songs.filter(function (s) { return ui.sel.has(s.id); });
    if (mode === "view") return view();
    return S.songs.slice();
  }
  function refreshAcc() {
    $("#nSelA").textContent = ui.sel.size; $("#nViewA").textContent = view().length; $("#nAllA").textContent = S.songs.length;
    var old = $("#acUrl"); if (old) old.remove();
    $("#acSync").hidden = !user; $("#syOn").checked = R.sync !== false; paintSync();
    if (user) {
      $("#acInfo").textContent = "Masuk sebagai " + (user.email || "akun Google") + ". Pakai akun yang sama dengan EvoLyric.";
      $("#acAuth").innerHTML = '<button id="acOut" type="button">Keluar</button><a class="lnk" href="' + CFG.APP + '" target="_blank" rel="noopener">Buka EvoLyric</a>';
      $("#acOut").onclick = function () { logout(); $("#dAcc").close(); };
      $("#acSend").hidden = false;
    } else {
      $("#acInfo").textContent = "Masuk dengan akun Google yang sama dengan EvoLyric, supaya lagu-lagu ini masuk ke perpustakaan EvoLyric-mu. Isi EvoLyric tidak ikut masuk ke EvoList.";
      $("#acAuth").innerHTML = '<button id="acIn" class="pri" type="button">Masuk dengan Google</button>';
      $("#acIn").onclick = login; $("#acSend").hidden = true;
      var u = location.origin + "/";
      $("#acAuth").insertAdjacentHTML("afterend", '<div id="acUrl" class="hint" style="margin-top:12px">Kalau setelah login kamu malah mendarat di EvoLyric, alamat EvoList ini belum didaftarkan di Supabase EvoLyric (Authentication → URL Configuration → Redirect URLs). Daftarkan persis alamat ini:<br><code id="acUrlT" style="user-select:all;word-break:break-all">' + esc(u) + '</code><div class="r" style="margin-top:8px"><button id="acUrlC" type="button">Salin alamat</button></div></div>');
      $("#acUrlC").onclick = function () { (navigator.clipboard ? navigator.clipboard.writeText(u) : Promise.reject()).then(function () { toast("Alamat tersalin"); }, function () { toast("Tekan lama alamatnya untuk menyalin"); }); };
    }
  }
  bAcc.onclick = function () {
    initClient(); refreshAcc();
    $("#swProg").hidden = true; $("#swGo").disabled = false; $("#swClose").textContent = "Tutup";
    $("#dAcc").showModal();
    if (sb) sb.auth.getSession().then(function (r) { user = r.data && r.data.session ? r.data.session.user : null; paintAcc(); refreshAcc(); });
  };
  var ctl = null;
  $("#evGo").onclick = function () { syncEvl(false); };
  $("#bEvl").onclick = function () { syncEvl(false); };
  $("#swGo").onclick = async function () {
    var mode = document.querySelector("input[name=sw]:checked").value, list = listFor(mode);
    if (!list.length) return toast("Tidak ada lagu");
    if (!confirm("Kirim " + list.length + " lagu ke EvoLyric-mu? Ini menambah lagu baru ke perpustakaanmu.")) return;
    var withLyr = $("#swLyr").checked, keepEmpty = $("#swEmpty").checked;
    ctl = { stop: false }; var go = $("#swGo"); go.disabled = true;
    $("#swProg").hidden = false; $("#swMiss").textContent = ""; $("#swClose").textContent = "Berhenti";
    $("#swClose").onclick = function () { if (ctl && !ctl.done) { ctl.stop = true; $("#swTxt").textContent += " Menghentikan…"; return; } $("#dAcc").close(); };
    var res = { ok: 0, dup: 0, miss: [], err: 0 }, n = list.length, i = 0;
    var upd = function () { $("#swBar").style.width = Math.round(i / n * 100) + "%"; $("#swTxt").textContent = i + " / " + n + " — masuk " + res.ok + ", sudah ada " + res.dup + ", tanpa lirik " + res.miss.length + (res.err ? ", gagal " + res.err : ""); };
    try {
      await needUser(); var ctx = await loadSets(); upd();
      for (; i < n; i++) {
        if (ctl.stop) break;
        var s = list[i], art = s.artist === "?" ? "" : s.artist;
        try {
          if (isDup(ctx.set, s.title, art)) { res.dup++; s.evl = true; upd(); continue; }
          var ly = "";
          if (withLyr) { var r = await lrcFind(s.title, art, true); if (r.state === "ok") ly = r.items[0].lyrics; await sleep(120); }
          if (!ly && !keepEmpty) { res.miss.push(s); upd(); continue; }
          await insertSong(ctx, s, ly); s.evl = true; res.ok++;
        } catch (e) {
          if (/jwt|401|not authenticated|permission denied|row-level/i.test(String((e && e.message) || e))) { throw e; }
          res.err++;
        }
        if (i % 10 === 0) save();
        upd();
      }
      i = Math.min(i, n); upd();
      $("#swTxt").textContent += ctl.stop ? " — dihentikan." : " — selesai.";
    } catch (e) {
      $("#swTxt").textContent = String(e && e.message) === "login" ? "Masuk dulu dengan Google." : "Berhenti karena error: " + ((e && e.message) || e);
    }
    save(); render(); ctl.done = true; go.disabled = false; $("#swClose").textContent = "Tutup";
    if (res.miss.length) $("#swMiss").textContent = "Liriknya tidak ketemu (tidak dikirim): " + res.miss.map(function (s) { return s.title + (s.artist && s.artist !== "?" ? " – " + s.artist : ""); }).join("; ");
  };

  /* ---------- cloud sync of EvoList's own lists (table evolist_lists, owner-only RLS; separate from EvoLyric songs) ---------- */
  var syTimer = 0, syBusy = false, syMsg = "", syLast = 0, syAgain = false;
  function payloadOf(l) { return { cats: l.cats, songs: l.songs, cols: l.cols, sorts: l.sorts, w: l.w }; }
  function hashOf(l) {
    var t = JSON.stringify(payloadOf(l)) + "|" + l.name, h = 5381;
    for (var i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0;
    return t.length + ":" + h;
  }
  function stamp(l) { var h = hashOf(l); if (l.h !== h) { l.h = h; l.ut = Date.now(); } }
  function paintSync() {
    var e = $("#syTxt"); if (!e) return;
    e.textContent = R.sync === false ? "Sinkron mati. Daftar hanya tersimpan di perangkat ini." : (syMsg || (syLast ? "Terakhir sinkron " + new Date(syLast).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" }) + "." : "Belum sinkron."));
  }
  function sOn() { return !!user && R.sync !== false && navigator.onLine !== false; }
  function syncSoon(ms) { clearTimeout(syTimer); syTimer = setTimeout(runSync, ms == null ? 3000 : ms); }
  function newUid() { return uuid().replace(/-/g, "").slice(0, 11); }
  function cloneLocal(l, suffix) { var c = JSON.parse(JSON.stringify(l)); c.id = newUid(); c.name = l.name + suffix; c.ut = Date.now(); c.sat = 0; c.h = ""; c.songs.forEach(function (x) { x.id = newUid(); delete x.evl; }); return c; }
  async function runSync() {
    if (!sOn()) { paintSync(); return; }
    if (syBusy) { syAgain = true; return; }
    syBusy = true; syMsg = "Menyinkron…"; paintSync();
    var activeId = R.active, changed = false;
    try {
      await needUser();
      R.lists.forEach(function (l) { if (l.id === "main") { var old = l.id; l.id = newUid(); if (R.active === old) R.active = l.id; try { idb("readonly", function (st) { return st.get("list:" + old); }).then(function (hd) { if (hd) idb("readwrite", function (st) { return st.put(hd, "list:" + l.id); }); }); } catch (e) {} } });
      var rr = await sb.from("evolist_lists").select("local_id,name,data,ut,deleted").eq("user_id", user.id);
      if (rr.error) throw rr.error;
      var rows = rr.data || [], inCloud = {};
      // an untouched empty default list is dropped when the account already has lists
      if (rows.some(function (x) { return !x.deleted; }) && R.lists.length === 1 && !R.lists[0].songs.length && !R.lists[0].sat) { R.lists = []; changed = true; }
      R.lists.forEach(stamp);
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i]; inCloud[row.local_id] = row; var loc = R.lists.find(function (l) { return l.id === row.local_id; });
        if (row.deleted) {
          if (loc && loc.ut <= row.ut) { R.lists = R.lists.filter(function (l) { return l !== loc; }); changed = true; }
          continue;
        }
        var d = row.data || {};
        var build = function () { return { id: row.local_id, name: row.name, cats: d.cats || [], songs: d.songs || [], cols: d.cols || {}, sorts: d.sorts || [{ k: "created", dir: "desc" }], w: d.w || {}, ut: +row.ut, sat: +row.ut, h: "" }; };
        if (!loc) { var nl = build(); nl.h = hashOf(nl); R.lists.push(nl); changed = true; continue; }
        if (+row.ut > loc.ut) {
          var dirty = loc.ut > (loc.sat || 0);
          if (dirty && hashOf(loc) !== (function () { var t = build(); return hashOf(t); })()) {
            if (confirm('Daftar "' + loc.name + '" berubah di perangkat ini dan di perangkat lain.\n\nOK = pakai versi dari akun (versi perangkat ini disimpan sebagai salinan).\nBatal = pakai versi perangkat ini.')) {
              R.lists.push(cloneLocal(loc, " (salinan)"));
            } else { continue; }
          }
          var rl = build(); rl.fs = loc.fs; Object.keys(loc).forEach(function (k) { if (/^fs/.test(k)) rl[k] = loc[k]; });
          rl.h = hashOf(rl); R.lists[R.lists.indexOf(loc)] = rl; changed = true;
        } else if (+row.ut === loc.ut) { loc.sat = loc.ut; }
      }
      // push what changed here
      var ups = [];
      R.lists.forEach(function (l) {
        if (!inCloud[l.id] || l.ut > (l.sat || 0) || (inCloud[l.id] && inCloud[l.id].deleted)) ups.push({ user_id: user.id, local_id: l.id, name: l.name, data: payloadOf(l), ut: l.ut || Date.now(), deleted: false, updated_at: new Date().toISOString() });
      });
      (R.del || []).forEach(function (id) { ups.push({ user_id: user.id, local_id: id, name: "", data: {}, ut: Date.now(), deleted: true, updated_at: new Date().toISOString() }); });
      for (var j = 0; j < ups.length; j += 5) {
        var up = await sb.from("evolist_lists").upsert(ups.slice(j, j + 5), { onConflict: "user_id,local_id" });
        if (up.error) throw up.error;
      }
      ups.forEach(function (u) { var l = R.lists.find(function (x) { return x.id === u.local_id; }); if (l) l.sat = u.ut; });
      R.del = [];
      if (!R.lists.length) { R.lists.push(blankList(newUid(), "Daftar 1")); changed = true; }
      if (!R.lists.some(function (l) { return l.id === R.active; })) { R.active = R.lists[0].id; changed = true; }
      if (R.active !== activeId || changed) { S = R.lists.find(function (l) { return l.id === R.active; }); ui.tab = "all"; ui.sel.clear(); }
      else S = R.lists.find(function (l) { return l.id === R.active; }) || S;
      syLast = Date.now(); syMsg = ""; _persist(); render();
    } catch (e) {
      syMsg = String(e && e.message) === "login" ? "Belum masuk." : "Gagal sinkron: " + ((e && e.message) || e);
    } finally { syBusy = false; paintSync(); if (syAgain) { syAgain = false; syncSoon(2000); } }
  }
  var _persist = function () { try { localStorage.setItem(LS, JSON.stringify(R)); } catch (e) {} };
  var _prevSave = save;
  save = function () { _prevSave(); try { stamp(S); } catch (e) {} _persist(); if (sOn()) syncSoon(3000); };
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible" && sOn() && Date.now() - syLast > 60000) syncSoon(500); });
  window.addEventListener("online", function () { syncSoon(1000); });
  $("#syOn").onchange = function (e) { R.sync = e.target.checked; _persist(); paintSync(); if (R.sync) syncSoon(200); };
  $("#syNow").onclick = function () { clearTimeout(syTimer); runSync(); };

  initClient();
})();
