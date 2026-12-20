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
  function setMsg(t, bad) { var e = $("#lyMsg"); e.textContent = t || ""; e.style.color = bad ? "var(--bad)" : ""; if (t) menu(true); }
  function menu(on) { $("#lyMenu").hidden = !on; }
  function setFont(v) {
    var nf = Math.max(FMIN, Math.min(FMAX, Math.round(v * 10) / 10)); if (nf === font) return;
    var L = $("#lyBody"), t = $("#lyTxt"), top = t.offsetTop, rl = 80, y = L.scrollTop + rl, old = font;
    font = nf; t.style.fontSize = nf + "px";
    if (y > top) L.scrollTop = top + (y - top) * nf / old - rl;
    pos = L.scrollTop;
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
      if (!cancel && !g.mv && performance.now() - g.t < 600 && curItems[curIdx]) setPlay(!playing);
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
    $("#lyTxt").textContent = it ? it.lyrics : "";
    $("#lyCopy").hidden = !it; $("#lySave").hidden = !it; $("#lyEdit").hidden = !it;
    $("#lyBody").scrollTop = 0; pos = 0;
    if (it) setMsg(it.synced ? "Lirik ini bertanda waktu (LRC), ditampilkan tanpa tanda waktu." : "");
  }
  async function openLyrics(id) {
    var s = S.songs.find(function (x) { return x.id === id; }); if (!s) return;
    cur = s; curItems = []; setPlay(false);
    font = s.lf || 32; speed = s.lsp || 5; $("#lyTxt").style.fontSize = font + "px"; setSpeed(speed);
    $("#lyT").textContent = s.title; $("#lyA").textContent = s.artist && s.artist !== "?" ? s.artist : "";
    $("#lySel").hidden = true; $("#lyTxt").textContent = "Mencari lirik…"; $("#lyMsg").textContent = ""; menu(false);
    $("#lyCopy").hidden = true; $("#lySave").hidden = true; $("#lyEdit").hidden = true; $("#lyGoogle").hidden = true;
    $("#lyBody").scrollTop = 0; pos = 0;
    $("#dLyr").showModal(); initClient(); lockWake(true);
    var r = await lrcFind(s.title, s.artist === "?" ? "" : s.artist, false);
    if (cur !== s) return;
    if (r.state === "ok") {
      curItems = r.items;
      var sel = $("#lySel");
      sel.innerHTML = r.items.map(function (x, i) { return '<option value="' + i + '">' + esc(x.artist + " — " + x.title + (x.variant ? " (" + x.variant + ")" : "")) + "</option>"; }).join("");
      sel.hidden = r.items.length < 2; showItem(0);
    } else {
      $("#lyTxt").textContent = r.state === "none" ? "Lirik tidak ditemukan di LRCLIB." : r.state === "offline" ? "Sedang offline." : "LRCLIB tidak bisa dihubungi. Coba lagi nanti.";
      $("#lyGoogle").hidden = false; menu(true);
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
  async function saveCur(openAfter) {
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
      cur.evl = true; save(); render(); done = true;
    } catch (e) {
      if (String(e && e.message) === "login") setMsg("Masuk dulu dengan Google lewat tombol akun di atas, supaya lagunya masuk ke akun EvoLyric-mu.", true);
      else setMsg("Gagal menyimpan: " + ((e && e.message) || e), true);
    } finally { b1.disabled = b2.disabled = false; }
    if (win) {
      if (done) {
        var q = "?evt=" + encodeURIComponent(cur.title) + (cur.artist && cur.artist !== "?" ? "&eva=" + encodeURIComponent(cur.artist) : "");
        if (localId) q = "?evedit=" + encodeURIComponent(localId) + "&" + q.slice(1);
        win.location = CFG.APP + "/" + q;
      } else win.close();
    }
  }
  $("#lySave").onclick = function () { saveCur(false); };
  $("#lyEdit").onclick = function () { saveCur(true); };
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
