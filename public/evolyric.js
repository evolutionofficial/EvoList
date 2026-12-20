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
      sb.auth.getSession().then(function (r) { user = r.data && r.data.session ? r.data.session.user : null; paintAcc(); });
      sb.auth.onAuthStateChange(function (_e, ses) { user = ses ? ses.user : null; paintAcc(); });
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
  <div class="lh"><h2 id="lyT"></h2><div class="hint" id="lyA" style="margin:2px 0 0"></div></div>\
  <div id="lyVer" class="r" hidden><select id="lySel" aria-label="Versi lirik"></select></div>\
  <div id="lyBody" class="lyr"></div>\
  <div id="lyMsg" class="hint"></div>\
  <div class="lf">\
    <button data-close type="button">Tutup</button><button id="lyMin" type="button" aria-label="Perkecil">A−</button><button id="lyPlus" type="button" aria-label="Perbesar">A+</button><button id="lyCopy" type="button">Salin</button>\
    <button id="lyGoogle" type="button">Cari di Google</button><button id="lySave" type="button">Simpan</button><button id="lyEdit" class="pri" type="button">Edit di EvoLyric</button>\
  </div>\
</dialog>\
<dialog id="dAcc">\
  <h2>EvoLyric</h2>\
  <div id="acInfo" class="hint" style="margin:0 0 10px"></div>\
  <div class="r" id="acAuth"></div>\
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

  /* ----- one song: view lyrics + save ----- */
  var cur = null, curItems = [], curIdx = 0;
  function setMsg(t, bad) { var e = $("#lyMsg"); e.textContent = t || ""; e.style.color = bad ? "var(--bad)" : ""; }
  function showItem(i) {
    curIdx = i; var it = curItems[i];
    $("#lyBody").textContent = it ? it.lyrics : "";
    $("#lyCopy").hidden = !it; $("#lySave").hidden = !it; $("#lyEdit").hidden = !it;
    if (it) setMsg(it.synced ? "Lirik ini bertanda waktu (LRC), ditampilkan tanpa tanda waktu." : "");
  }
  async function openLyrics(id) {
    var s = S.songs.find(function (x) { return x.id === id; }); if (!s) return;
    cur = s; curItems = [];
    $("#lyT").textContent = s.title; $("#lyA").textContent = s.artist && s.artist !== "?" ? s.artist : "Artis belum diisi";
    $("#lyVer").hidden = true; $("#lyBody").textContent = "Mencari lirik…"; setMsg("");
    $("#lyCopy").hidden = true; $("#lySave").hidden = true; $("#lyEdit").hidden = true; $("#lyGoogle").hidden = true;
    $("#dLyr").showModal(); initClient();
    var r = await lrcFind(s.title, s.artist === "?" ? "" : s.artist, false);
    if (cur !== s) return;
    if (r.state === "ok") {
      curItems = r.items;
      var sel = $("#lySel");
      sel.innerHTML = r.items.map(function (x, i) { return '<option value="' + i + '">' + esc(x.artist + " — " + x.title + (x.variant ? " (" + x.variant + ")" : "")) + "</option>"; }).join("");
      $("#lyVer").hidden = r.items.length < 2; showItem(0);
    } else {
      $("#lyBody").textContent = r.state === "none" ? "Lirik tidak ditemukan di LRCLIB." : r.state === "offline" ? "Sedang offline." : "LRCLIB tidak bisa dihubungi. Coba lagi nanti.";
      $("#lyGoogle").hidden = false;
    }
  }
  var lf = +(localStorage.getItem("evolist.lf") || 28);
  function setLf(v) { lf = Math.max(16, Math.min(64, v)); $("#lyBody").style.setProperty("--lf", lf + "px"); try { localStorage.setItem("evolist.lf", lf); } catch (e) {} }
  setLf(lf);
  $("#lyMin").onclick = function () { setLf(lf - 3); }; $("#lyPlus").onclick = function () { setLf(lf + 3); };
  $("#lySel").onchange = function (e) { showItem(+e.target.value); };
  $("#lyCopy").onclick = function () {
    var t = $("#lyBody").textContent;
    (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(function () { toast("Tersalin"); }, function () { toast("Gagal menyalin"); });
  };
  $("#lyGoogle").onclick = function () {
    window.open("https://www.google.com/search?q=" + encodeURIComponent("lirik " + cur.title + " " + (cur.artist !== "?" ? cur.artist : "")), "_blank");
  };
  async function saveCur(openAfter) {
    var it = curItems[curIdx]; if (!it || !cur) return;
    var b1 = $("#lySave"), b2 = $("#lyEdit"); b1.disabled = b2.disabled = true;
    var win = openAfter ? window.open("", "_blank") : null;
    var done = false;
    try {
      await needUser();
      setMsg("Menyimpan…");
      var ctx = await loadSets();
      if (isDup(ctx.set, cur.title, cur.artist === "?" ? "" : cur.artist)) { setMsg("Lagu ini sudah ada di EvoLyric-mu, jadi tidak dibuat lagi."); }
      else { await insertSong(ctx, cur, it.lyrics); setMsg("Tersimpan di EvoLyric."); }
      cur.evl = true; save(); render(); done = true;
    } catch (e) {
      if (String(e && e.message) === "login") setMsg("Masuk dulu dengan Google lewat tombol akun di atas, supaya lagunya masuk ke akun EvoLyric-mu.", true);
      else setMsg("Gagal menyimpan: " + ((e && e.message) || e), true);
    } finally { b1.disabled = b2.disabled = false; }
    if (win) { if (done) win.location = CFG.APP; else win.close(); }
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
    if (user) {
      $("#acInfo").textContent = "Masuk sebagai " + (user.email || "akun Google") + ". Pakai akun yang sama dengan EvoLyric.";
      $("#acAuth").innerHTML = '<button id="acOut" type="button">Keluar</button><a class="lnk" href="' + CFG.APP + '" target="_blank" rel="noopener">Buka EvoLyric</a>';
      $("#acOut").onclick = function () { logout(); $("#dAcc").close(); };
      $("#acSend").hidden = false;
    } else {
      $("#acInfo").textContent = "Masuk dengan akun Google yang sama dengan EvoLyric, supaya lagu-lagu ini masuk ke perpustakaan EvoLyric-mu. Isi EvoLyric tidak ikut masuk ke EvoList.";
      $("#acAuth").innerHTML = '<button id="acIn" class="pri" type="button">Masuk dengan Google</button>';
      $("#acIn").onclick = login; $("#acSend").hidden = true;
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

  initClient();
})();
