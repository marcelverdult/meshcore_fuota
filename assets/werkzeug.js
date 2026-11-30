(function () {
  // Tool page (werkzeug.html): glue between the form and the modules werkzeug-dfu.js (window.fuotaDfu, flashing)
  // and werkzeug-cli.js (window.WerkzeugCli, settings). The firmware list and the ZIPs come from firmware/ on this site.
  "use strict";

  // flashing time of the seed package, measured on a FakeTec with the Node version of werkzeug-dfu.js (29.8 s and
  // 30.0 s after the read-timer fix, same as adafruit-nrfutil with 30.5 s and 30.8 s). Not measured in the browser.
  var FLASH_SECONDS = 30;

  var dfu = window.fuotaDfu, cli = window.WerkzeugCli;
  var $ = function (id) { return document.getElementById(id); };
  var hasSerial = "serial" in navigator;
  var images = [], current = null, flashing = null, cliPort = null, session = null;

  function lang() { return document.documentElement.getAttribute("data-lang") === "en" ? "en" : "de"; }
  // both languages side by side, site.css shows the one that is switched on
  function bi(de, en) {
    var f = document.createDocumentFragment();
    [["de", de], ["en", en]].forEach(function (p) { var s = document.createElement("span"); s.lang = p[0]; s.textContent = p[1]; f.appendChild(s); });
    return f;
  }
  function set(el, de, en, cls) { el.textContent = ""; el.className = el.className.replace(/\s*\b(ok|err)\b/g, "") + (cls ? " " + cls : ""); el.appendChild(bi(de, en === undefined ? de : en)); }
  function tag(cls, de, en) { var s = document.createElement("span"); s.className = "m " + cls; s.appendChild(bi(de, en)); return s; }
  function code(t) { var c = document.createElement("code"); c.textContent = t; return c; }
  function flow(step, state) { var li = document.querySelector('.wz-flow li[data-step="' + step + '"]'); li.classList.remove("on", "done"); if (state) li.classList.add(state); }
  function cancelled(e) { return e && (e.name === "NotFoundError" || e.name === "AbortError"); }

  // ---- duration text, from FLASH_SECONDS only ----
  document.querySelectorAll(".wz-dur-de").forEach(function (s) { s.textContent = "etwa " + FLASH_SECONDS + " Sekunden (unter Node am FakeTec gemessen, im Browser noch nicht)"; });
  document.querySelectorAll(".wz-dur-en").forEach(function (s) { s.textContent = "about " + FLASH_SECONDS + " seconds (measured under Node on a FakeTec, not yet in the browser)"; });

  // ---- step 1: board and version ----
  function boards() {
    var seen = {}, out = [];
    images.forEach(function (im) { if (!seen[im.board]) { seen[im.board] = { board: im.board, name: im.name, measured: false }; out.push(seen[im.board]); } if (im.measured) seen[im.board].measured = true; });
    return out;
  }
  function option(value, de, en) {
    var o = document.createElement("option"); o.value = value; o.setAttribute("data-de", de); o.setAttribute("data-en", en);
    o.textContent = lang() === "en" ? en : de; return o;
  }
  function fillVersions() {
    var sel = $("wz-version-sel"), b = $("wz-board-sel").value; sel.textContent = "";
    images.forEach(function (im, i) {
      if (im.board !== b) return;
      var de = im.tag + (im.test ? ", Testversion" : "") + ", " + (im.package === "seed" ? "Seed-Paket" : im.package === "base" ? "Empfänger-Paket" : "Paket " + im.package);
      var en = im.tag + (im.test ? ", test version" : "") + ", " + (im.package === "seed" ? "seed package" : im.package === "base" ? "receiver package" : im.package + " package");
      sel.appendChild(option(String(i), de, en));
    });
    pick();
  }
  function pick() {
    current = images[Number($("wz-version-sel").value)] || null;
    var info = $("wz-info"); info.textContent = "";
    if (!current) return;
    info.appendChild(code(current.file));
    info.appendChild(document.createTextNode("S140 " + current.softdevice));
    info.appendChild(current.measured ? tag("meas", "am Gerät gemessen", "measured on a device") : tag("open", "am Gerät nicht gemessen", "not measured on a device"));
    if (current.test) info.appendChild(tag("open", "Testversion", "test version"));
    var sum = code("SHA-256 " + current.sha256.slice(0, 12) + "…"); sum.title = current.sha256; info.appendChild(sum);
    document.querySelectorAll(".wz-uf2").forEach(function (a) { a.href = current.uf2; });
    $("wz-flow-1").textContent = current.name + ", " + current.tag;
    updateName();
  }
  function loadList() {
    return fetch("firmware/firmware.json", { cache: "no-cache" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then(function (j) {
      images = j.images || [];
      var sel = $("wz-board-sel");
      boards().forEach(function (b) {
        sel.appendChild(option(b.board, b.name + (b.measured ? "" : " (am Gerät nicht gemessen)"), b.name + (b.measured ? "" : " (not measured on a device)")));
      });
      fillVersions();
      flow(1, "done"); flow(2, "on");
    }).catch(function (e) {
      set($("wz-info"), "Die Firmware-Liste lässt sich nicht laden (" + e.message + "). Lade die Seite neu.",
        "Cannot load the firmware list (" + e.message + "). Reload the page.", "err");
    });
  }

  // ---- step 2: flashing ----
  var PHASE = {
    verify: ["Prüfe die SHA-256-Summe.", "Checking the SHA-256 sum."],
    touch: ["Starte den Repeater in den Bootloader neu.", "Restarting the repeater into the bootloader."],
    bootloader: ["Warte auf den Bootloader-Port.", "Waiting for the bootloader port."],
    erase: ["Lösche den Bereich der Anwendung.", "Erasing the application area."],
    init: ["Sende den Kopf des Pakets.", "Sending the package header."],
    stop: ["Schließe das Schreiben ab.", "Finishing the write."],
    activate: ["Der Repeater übernimmt die neue Firmware.", "The repeater takes over the new firmware."]
  };
  function progress(p) {
    var st = $("wz-flash-status"), pct = p.total ? Math.round(100 * p.sent / p.total) : 0;
    $("wz-bar-fill").style.width = pct + "%";
    document.querySelector(".wz-bar").setAttribute("aria-valuenow", String(pct));
    if (p.phase === "data") {
      var kb = function (n) { return Math.round(n / 1024); };
      set(st, "Schreibe die Anwendung: " + pct + " % (" + kb(p.sent) + " von " + kb(p.total) + " KB).",
        "Writing the application: " + pct + " % (" + kb(p.sent) + " of " + kb(p.total) + " KB).");
    } else if (PHASE[p.phase]) set(st, PHASE[p.phase][0], PHASE[p.phase][1]);
  }
  // second port dialog: Chrome only opens it from a click, so the page shows a button and waits for it
  function askBootloader(signal) {
    return function () {
      var btn = $("wz-bl-btn");
      set($("wz-flash-status"), "Der Repeater ist im Bootloader. Klicke auf Bootloader-Port wählen und wähle ihn noch einmal.",
        "The repeater is in the bootloader. Click Pick the bootloader port and pick it once more.");
      btn.hidden = false; btn.focus();
      return new Promise(function (ok, fail) {
        function done() { btn.hidden = true; btn.onclick = null; signal.removeEventListener("abort", stop); }
        function stop() { done(); fail(dfu.DfuError("aborted")); }
        signal.addEventListener("abort", stop);
        btn.onclick = function () {
          navigator.serial.requestPort().then(function (p) { done(); ok(dfu.webSerialTransport(p)); },
            function (e) { if (!cancelled(e)) { done(); fail(e); } });   // closed the dialog: the button stays
        };
      });
    };
  }
  function flash() {
    if (!current || flashing) return;
    var ctl = new AbortController(), st = $("wz-flash-status"), inBl = $("wz-inbl").checked;
    // the first dialog has to open straight from the click, before anything is loaded
    var first = navigator.serial.requestPort();
    flashing = ctl;
    $("wz-flash-btn").disabled = true; $("wz-abort-btn").hidden = false; $("wz-bar-fill").style.width = "0";
    var img = current;
    Promise.all([first, closeCli()]).then(function (r) {
      var port = dfu.webSerialTransport(r[0]);
      set(st, "Lade " + img.file + ".", "Loading " + img.file + ".");
      return fetch("firmware/" + img.file).then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.arrayBuffer();
      }).then(function (zip) {
        return dfu.flash({
          zip: new Uint8Array(zip), sha256: img.sha256, signal: ctl.signal, onProgress: progress,
          app: inBl ? null : port, bootloader: inBl ? port : askBootloader(ctl.signal)
        });
      });
    }).then(function () {
      set(st, "Fertig: " + img.name + " läuft mit " + img.tag + ". Weiter mit Schritt 3.",
        "Done: " + img.name + " runs " + img.tag + ". Go on with step 3.", "ok");
      flow(2, "done"); flow(3, "on");
    }, function (e) {
      if (cancelled(e) && !e.key) set(st, "Kein Port gewählt. Nichts geflasht.", "No port picked. Nothing was flashed.", "err");
      else if (e && e.key) set(st, e.de + (e.detail ? " (" + e.detail + ")" : ""), dfu.text(e.key, "en") + (e.detail ? " (" + e.detail + ")" : ""), "err");
      else set(st, "Fehler: " + (e && e.message) + ". Gerät neu einstecken und erneut versuchen.",
        "Error: " + (e && e.message) + ". Replug the device and try again.", "err");
    }).then(function () {
      flashing = null; $("wz-flash-btn").disabled = !hasSerial; $("wz-abort-btn").hidden = true; $("wz-bl-btn").hidden = true;
    });
  }

  // ---- step 3 and 4: settings over the serial CLI ----
  // line adapter for WerkzeugCli: writeLine sends text plus "\r"; readLines waits for the first byte, then until 100 ms of quiet
  function lineTransport(port) {
    var reader = null, loop = null, enc = new TextEncoder(), dec = new TextDecoder(), buf = cli.createLineBuffer({ quietMs: 100 });
    return {
      open: function () {
        return port.open({ baudRate: 115200 }).then(function () {
          reader = port.readable.getReader();
          loop = (async function () {
            try { for (;;) { var r = await reader.read(); if (r.done) break; buf.push(dec.decode(r.value, { stream: true })); } } catch (e) {}
          })();
        });
      },
      writeLine: function (t) {
        var w = port.writable.getWriter();
        return w.write(enc.encode(t + "\r")).finally(function () { w.releaseLock(); });
      },
      readLines: buf.readLines,
      close: async function () {
        if (reader) { try { await reader.cancel(); } catch (e) {} await loop; reader.releaseLock(); reader = null; }
        try { await port.close(); } catch (e) {}
      }
    };
  }
  function closeCli() {
    var t = cliPort; cliPort = null; session = null;
    $("wz-apply-btn").disabled = true; $("wz-read-btn").disabled = true;
    chBase = null; hpBase = null; chRows = []; hpRows = []; renderLists();
    return t ? t.close() : Promise.resolve();
  }
  function connect() {
    var st = $("wz-cli-status");
    var asked = navigator.serial.requestPort();
    closeCli().then(function () { return asked; }).then(function (p) {
      var t = lineTransport(p);
      return t.open().then(function () { cliPort = t; session = cli.createSession(t); return session.probe(); });
    }).then(function (r) {
      if (r.kind === "timeout") { set(st, "Keine Antwort vom Gerät. Ist die Repeater-Firmware gestartet?", "No answer from the device. Has the repeater firmware started?", "err"); return; }
      set(st, "Verbunden: " + r.text, "Connected: " + r.text, "ok");
      $("wz-read-btn").disabled = false; readLists(); plan();
    }, function (e) {
      if (cancelled(e)) set(st, "Kein Port gewählt.", "No port picked.", "err");
      else set(st, "Der Port lässt sich nicht öffnen (" + e.message + "). Ist er in einem anderen Programm offen?",
        "Cannot open the port (" + e.message + "). Is it open in another program?", "err");
    });
  }
  function settings() {
    var f = $("wz-form").elements, s = {}, v = function (n) { return f[n].value.trim(); };
    if (v("name")) s.name = v("name");
    ["lat", "lon", "tx", "advert.interval", "flood.advert.interval", "repeat", "filter", "flood.max", "flood.max.advert",
      "flood.max.unscoped", "fuota.auto", "fuota.relay"].forEach(function (k) { if (v(k)) s[k] = v(k); });
    if (v("freq") || v("bw") || v("sf") || v("cr")) s.radio = { freq: v("freq"), bw: v("bw"), sf: v("sf"), cr: v("cr") };
    var cd = chDiff(), hd = hpDiff();
    if (cd.del.length) s.channelsDel = cd.del;
    if (cd.add.length) s.channels = cd.add;
    if (hd.del.length) s.hopsDel = hd.del;
    if (hd.add.length) s.hops = hd.add;
    return s;
  }
  function updateName() {
    var name = $("wz-name").value.trim(), cnt = $("wz-name-count"), pv = $("wz-name-preview"), hint = $("wz-name-advert");
    var bytes = cli.utf8Length(name), r = name ? cli.validate("name", name) : { ok: true };
    cnt.textContent = ""; cnt.appendChild(bi(bytes + " von " + cli.NAME_MAX_BYTES + " Byte", bytes + " of " + cli.NAME_MAX_BYTES + " bytes"));
    $("wz-name").setAttribute("aria-invalid", r.ok ? "false" : "true");
    pv.textContent = "";
    if (!r.ok) pv.appendChild(bi(r.error.de, r.error.en));
    var lat = $("wz-form").elements.lat.value.trim(), lon = $("wz-form").elements.lon.value.trim(), withLoc = !!(lat && lon);
    var cut = name && r.ok ? cli.advertName(name, withLoc) : name;
    hint.hidden = !(name && r.ok && cut !== name);
    hint.textContent = "";
    if (!hint.hidden) {
      var limit = withLoc ? cli.ADVERT_NAME_BYTES_WITH_LOCATION : cli.ADVERT_NAME_BYTES;
      hint.appendChild(bi("Im Advert passen nur " + limit + " Byte vom Namen" + (withLoc ? " (mit Standort)" : "") + ". Andere sehen: ", "The advert has room for only " + limit + " bytes of the name" + (withLoc ? " (with a location)" : "") + ". Others see: "));
      hint.appendChild(code(cut));
    }
  }
  function plan() {
    var p = cli.planConfig(settings()), errs = $("wz-errors"), log = $("wz-log");
    errs.textContent = "";
    p.errors.forEach(function (e) { var li = document.createElement("li"); li.appendChild(code(e.key)); li.appendChild(document.createTextNode(": ")); li.appendChild(bi(e.error.de, e.error.en)); errs.appendChild(li); });
    log.hidden = false; log.textContent = "";
    if (!p.steps.length && !p.errors.length) log.appendChild(bi("Alle Felder sind leer: nichts zu senden.", "All fields are empty: nothing to send."));
    p.steps.forEach(function (s) { log.appendChild(document.createTextNode("> " + s.line + "\n")); });
    if (p.steps.some(function (s) { return s.key === "radio"; }))
      log.appendChild(bi("Die Funkwerte gelten erst nach einem Neustart: danach USB-Kabel kurz ziehen.", "The radio values apply after a restart: unplug the USB cable briefly afterwards."));
    $("wz-apply-btn").disabled = !session || !!p.errors.length || !p.steps.length;
    return p;
  }
  function apply() {
    if (!session || !plan().steps.length) return;
    var log = $("wz-log"), st = $("wz-cli-status");
    log.textContent = ""; $("wz-apply-btn").disabled = true;
    cli.applyConfig(session, settings(), function (step, r) {
      var line = document.createElement("span"); line.className = r.kind === "reply" ? "ok" : "err";
      line.textContent = "> " + (r.line || step.line) + "\n  <- " + (r.text !== null ? r.text : r.kind) + "\n";
      log.appendChild(line);
    }).then(function (res) {
      if (res.ok) { set(st, "Alle Befehle angenommen. Weiter mit Schritt 4.", "All commands accepted. Go on with step 4.", "ok"); flow(3, "done"); flow(4, "on"); return verifyLists(); }
      else if (res.stage === "probe") set(st, res.error.de, res.error.en, "err");
      else if (res.stage === "verify") set(st, "advert.interval: erwartet " + res.expected + ", gelesen " + res.got + ". Setze den Wert noch einmal.",
        "advert.interval: expected " + res.expected + ", read " + res.got + ". Set the value once more.", "err");
      else if (res.stage === "send") set(st, "Der Repeater hat " + res.step.line + " nicht angenommen. Die Befehle danach sind nicht gesendet.",
        "The repeater did not accept " + res.step.line + ". The commands after it were not sent.", "err");
      else set(st, "Bitte die markierten Felder korrigieren.", "Please correct the marked fields.", "err");
    }).then(function () { $("wz-apply-btn").disabled = !session; });
  }
  // ---- filter lists: read from the repeater, edit as a table, send as del/add, read back and compare ----
  // chRows: {name, hops (0 = drop), orig: entry from the device or null, removed, hits, dropped}; hpRows: {prefix, orig, removed, dropped}
  var chBase = null, hpBase = null, chRows = [], hpRows = [], listState = { ch: null, hp: null };
  var MAX_ENTRIES = 8;   // ChannelFilter.h:23, HopFilter.h:23
  function el(tagName, cls, text) { var e = document.createElement(tagName); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
  function chWanted() { return chRows.filter(function (r) { return !r.removed; }); }
  function hpWanted() { return hpRows.filter(function (r) { return !r.removed; }); }
  function chDiff() { return chBase ? cli.diffChannels(chBase, chWanted().map(function (r) { return { name: r.name, hops: r.hops }; })) : { del: [], add: [] }; }
  function hpDiff() { return hpBase ? cli.diffHops(hpBase.map(function (e) { return e.prefix; }), hpWanted().map(function (r) { return r.prefix; })) : { del: [], add: [] }; }
  function rowsFrom(base, kind) {
    return base.map(function (e) { return kind === "ch" ? { name: e.name, hops: e.hops, orig: e, removed: false, hits: e.hits, dropped: e.dropped } : { prefix: e.prefix, orig: e, removed: false, dropped: e.dropped }; });
  }
  function listResult(de, en, cls) { var r = $("wz-lists-result"); r.hidden = !de; r.className = "wz-small wz-listresult" + (cls ? " " + cls : ""); r.textContent = ""; if (de) r.appendChild(bi(de, en)); }
  function listError(id, de, en) { var e = $(id); e.hidden = !de; e.textContent = ""; if (de) e.appendChild(bi(de, en)); }
  function statusNote(st) {   // damaged, unknown, error: the list cannot be edited
    if (st.state === "damaged") return ["Der Repeater meldet: Datei beschädigt (" + st.reason + "). Die Liste lässt sich nicht lesen oder ändern.", "The repeater reports: file damaged (" + st.reason + "). The list cannot be read or changed."];
    if (st.state === "unknown") return ["Die Antwort des Repeaters passt nicht zum erwarteten Format: " + st.raw, "The repeater's answer does not match the expected format: " + st.raw];
    return ["Lesen fehlgeschlagen (" + st.kind + ").", "Reading failed (" + st.kind + ")."];
  }
  function renderLists() {
    var connected = !!session, ch = listState.ch, hp = listState.hp;
    var chOk = connected && chBase !== null, hpOk = connected && hpBase !== null;
    // channel list
    $("wz-ch-tab").hidden = !chOk || !chRows.length; $("wz-ch-add").hidden = !chOk; $("wz-ch-reread").hidden = !connected;
    $("wz-ch-factory").hidden = !connected || !(chOk || (ch && ch.state === "damaged"));
    var cnt = $("wz-ch-count"); cnt.textContent = "";
    var tb = $("wz-ch-rows"); tb.textContent = "";
    var changes = 0;
    if (chOk) {
      chRows.forEach(function (r, i) {
        var tr = el("tr"), changed = r.orig && !r.removed && r.orig.hops !== r.hops;
        if (!r.orig) { tr.className = "new"; changes++; } else if (r.removed) { tr.className = "del"; changes++; } else if (changed) { tr.className = "chg"; changes++; }
        var c1 = el("td", "m", r.name);
        if (!r.orig) c1.appendChild(el("span", "wz-badge new")).appendChild(bi("neu", "new"));
        else if (r.removed) c1.appendChild(el("span", "wz-badge del")).appendChild(bi("wird entfernt", "to be removed"));
        else if (changed) c1.appendChild(el("span", "wz-badge chg")).appendChild(bi("geändert", "changed"));
        var c2 = el("td"), sel = el("select"), hops = el("input", "wz-n");
        [["drop", "verwerfen", "drop"], ["hops", "weiterleiten bis", "forward up to"]].forEach(function (o) { sel.appendChild(option(o[0], o[1], o[2])); });
        sel.value = r.hops ? "hops" : "drop"; sel.disabled = r.removed; sel.setAttribute("aria-label", "Regel " + r.name);
        hops.value = r.hops ? String(r.hops) : ""; hops.disabled = r.removed || !r.hops; hops.inputMode = "numeric"; hops.setAttribute("aria-label", "Hops " + r.name);
        sel.addEventListener("change", function () { r.hops = sel.value === "hops" ? (r.orig && r.orig.hops ? r.orig.hops : 3) : 0; chEdited(); });
        hops.addEventListener("input", function () {   // state only: a re-render here would drop the focus; "change" redraws
          var v = hops.value.trim(), n = /^[0-9]{1,3}$/.test(v) ? Number(v) : NaN, ok = n >= 1 && n <= 64;
          hops.setAttribute("aria-invalid", ok ? "false" : "true");
          r.hops = ok ? n : (v === "" ? -1 : v);   // an invalid value stays visible to planConfig as an error, never as "drop"
          $("wz-apply-btn").disabled = true;
        });
        hops.addEventListener("change", chEdited);
        c2.appendChild(sel); var c3 = el("td"); c3.appendChild(hops);
        var c4 = el("td", "m", r.orig ? r.hits + " / " + r.dropped : "-");
        var c5 = el("td"), b = el("button", "stepbtn rm"); b.type = "button";
        b.appendChild(bi(r.removed ? "Zurück" : "Entfernen", r.removed ? "Undo" : "Remove"));
        b.addEventListener("click", function () { if (!r.orig) chRows.splice(i, 1); else r.removed = !r.removed; chEdited(); });
        c5.appendChild(b);
        [c1, c2, c3, c4, c5].forEach(function (c) { tr.appendChild(c); });
        tb.appendChild(tr);
      });
      var n = chWanted().length;
      cnt.appendChild(bi(n + " von " + MAX_ENTRIES + " Einträgen" + (changes ? ", " + changes + (changes === 1 ? " Änderung" : " Änderungen") + " offen" : ""), n + " of " + MAX_ENTRIES + " entries" + (changes ? ", " + changes + (changes === 1 ? " change" : " changes") + " open" : "")));
      $("wz-ch-addbtn").disabled = n >= MAX_ENTRIES;
      $("wz-ch-note").hidden = !chRows.some(function (r) { return r.orig && !r.removed && r.orig.hops !== r.hops; });
      if (!chRows.length) cnt.appendChild(bi(" Die Liste ist leer, der Filter verwirft nichts.", " The list is empty, the filter drops nothing."));
      if (n >= MAX_ENTRIES) listError("wz-ch-error", "Die Liste ist voll (8 Einträge). Entferne einen Eintrag, bevor du einen neuen anlegst.", "The list is full (8 entries). Remove one before you add another.");
    } else {
      $("wz-ch-note").hidden = true;
      if (!connected) cnt.appendChild(bi("Nach dem Verbinden lesen.", "Read after connecting."));
      else if (ch && ch.state !== "ok") cnt.appendChild(bi(statusNote(ch)[0], statusNote(ch)[1]));
    }
    // hop list
    $("wz-hp-tab").hidden = !hpOk || !hpRows.length; $("wz-hp-add").hidden = !hpOk;
    var hc = $("wz-hp-count"); hc.textContent = ""; var hb = $("wz-hp-rows"); hb.textContent = "";
    if (hpOk) {
      hpRows.forEach(function (r, i) {
        var tr = el("tr"); if (!r.orig) tr.className = "new"; else if (r.removed) tr.className = "del";
        var c1 = el("td", "m", r.prefix);
        if (!r.orig) c1.appendChild(el("span", "wz-badge new")).appendChild(bi("neu", "new"));
        else if (r.removed) c1.appendChild(el("span", "wz-badge del")).appendChild(bi("wird entfernt", "to be removed"));
        var c2 = el("td", "m", r.orig ? r.dropped.join(" / ") : "-"), c3 = el("td"), b = el("button", "stepbtn rm"); b.type = "button";
        b.appendChild(bi(r.removed ? "Zurück" : "Entfernen", r.removed ? "Undo" : "Remove"));
        b.addEventListener("click", function () { if (!r.orig) hpRows.splice(i, 1); else r.removed = !r.removed; hpEdited(); });
        c3.appendChild(b); [c1, c2, c3].forEach(function (c) { tr.appendChild(c); }); hb.appendChild(tr);
      });
      var hn = hpWanted().length, hchg = hpRows.filter(function (r) { return !r.orig || r.removed; }).length;
      hc.appendChild(bi(hn + " von " + MAX_ENTRIES + " Einträgen" + (hp.switchOn === false ? ", Filter aus" : "") + (hchg ? ", " + hchg + " offen" : ""), hn + " of " + MAX_ENTRIES + " entries" + (hp.switchOn === false ? ", filter off" : "") + (hchg ? ", " + hchg + " open" : "")));
      $("wz-hp-addbtn").disabled = hn >= MAX_ENTRIES;
      if (!hpRows.length) hc.appendChild(bi(" Die Liste ist leer.", " The list is empty."));
    } else if (!connected) hc.appendChild(bi("Nach dem Verbinden lesen.", "Read after connecting."));
    else if (hp && hp.state !== "ok") hc.appendChild(bi(statusNote(hp)[0], statusNote(hp)[1]));
  }
  function chEdited() { listError("wz-ch-error", ""); $("wz-apply-btn").disabled = true; renderLists(); }
  function hpEdited() { listError("wz-hp-error", ""); $("wz-apply-btn").disabled = true; renderLists(); }
  function readLists() {
    if (!session) return Promise.resolve();
    listResult("Lese die Filterlisten.", "Reading the filter lists.");
    return cli.readFilterList(session, "channel").then(function (ch) {
      listState.ch = ch; chBase = ch.state === "ok" || ch.state === "empty" ? ch.entries : null; chRows = chBase ? rowsFrom(chBase, "ch") : [];
      return cli.readFilterList(session, "hop");
    }).then(function (hp) {
      listState.hp = hp; hpBase = hp.state === "ok" || hp.state === "empty" ? hp.entries : null; hpRows = hpBase ? rowsFrom(hpBase, "hp") : [];
      renderLists(); listResult("");
    }, function (e) { listResult("Fehler beim Lesen der Listen: " + e.message, "Error while reading the lists: " + e.message, "err"); });
  }
  function verifyLists() {   // after a successful write: read back and compare with what the table asked for
    var wantCh = chWanted().map(function (r) { return { name: r.name, hops: r.hops }; }), wantHp = hpWanted().map(function (r) { return r.prefix; });
    var touched = !!(chDiff().del.length || chDiff().add.length || hpDiff().del.length || hpDiff().add.length);
    if (!touched) return Promise.resolve();
    return cli.readFilterList(session, "channel").then(function (ch) {
      var cc = ch.state === "ok" || ch.state === "empty" ? cli.compareChannels(ch.entries, wantCh) : null;
      return cli.readFilterList(session, "hop").then(function (hp) {
        var hc = hp.state === "ok" || hp.state === "empty" ? cli.compareHops(hp.entries.map(function (e) { return e.prefix; }), wantHp) : null;
        listState.ch = ch; listState.hp = hp;
        chBase = cc ? ch.entries : null; chRows = chBase ? rowsFrom(chBase, "ch") : []; hpBase = hc ? hp.entries : null; hpRows = hpBase ? rowsFrom(hpBase, "hp") : [];
        renderLists();
        if (cc && hc && cc.ok && hc.ok) listResult("Gelesen und verglichen: Kanalfilter-Liste (" + ch.entries.length + ") und Hop-Filter-Liste (" + hp.entries.length + ") stimmen mit der Eingabe überein.",
          "Read back and compared: the channel filter list (" + ch.entries.length + ") and the hop filter list (" + hp.entries.length + ") match what you entered.", "ok");
        else {
          var parts = [];
          if (!cc) parts.push("Kanalliste nicht lesbar"); else if (!cc.ok) parts.push("Kanalliste weicht ab: fehlt " + (cc.missing.join(", ") || "nichts") + ", zu viel " + (cc.extra.join(", ") || "nichts") + (cc.wrong.length ? ", falsche Hops " + cc.wrong.map(function (w) { return w.name + " (" + w.got + ", erwartet " + w.want + ")"; }).join(", ") : ""));
          if (!hc) parts.push("Hop-Liste nicht lesbar"); else if (!hc.ok) parts.push("Hop-Liste weicht ab: fehlt " + (hc.missing.join(", ") || "nichts") + ", zu viel " + (hc.extra.join(", ") || "nichts"));
          listResult(parts.join(". ") + ".", parts.join(". ") + ".", "err");
        }
      });
    }, function (e) { listResult("Fehler beim Zurücklesen: " + e.message, "Error while reading back: " + e.message, "err"); });
  }
  function addChannel() {
    var name = $("wz-ch-name").value.trim(), rule = $("wz-ch-rule").value, hv = $("wz-ch-hops").value.trim();
    var hops = rule === "hops" ? hv : "", r = cli.buildLine("filter.channel.del", name);   // checks the name alone
    if (r.ok) r = cli.buildLine("filter.channel.add", name + (rule === "hops" ? " hops " + hv : ""));
    if (!r.ok) { $("wz-ch-name").setAttribute("aria-invalid", "true"); listError("wz-ch-error", r.error.de, r.error.en); return; }
    if (chRows.some(function (x) { return x.name === name && !x.removed; })) { listError("wz-ch-error", "Der Kanal steht schon in der Liste.", "The channel is already in the list."); return; }
    var back = chRows.filter(function (x) { return x.name === name && x.removed; })[0];
    var n = hops ? Number(hops) : 0;
    if (back) { back.removed = false; back.hops = n; } else chRows.push({ name: name, hops: n, orig: null, removed: false });
    $("wz-ch-name").value = ""; $("wz-ch-hops").value = ""; $("wz-ch-name").removeAttribute("aria-invalid"); chEdited();
  }
  function addHop() {
    var raw = $("wz-hp-hex").value.trim(), v = cli.validate("filter.hop.add", raw), pre = v.ok ? cli.hopPrefix(raw) : null;
    if (!v.ok) { $("wz-hp-hex").setAttribute("aria-invalid", "true"); listError("wz-hp-error", v.error.de, v.error.en); return; }
    if (hpRows.some(function (x) { return x.prefix === pre && !x.removed; })) { listError("wz-hp-error", "Der Nachbar steht schon in der Liste.", "The neighbour is already in the list."); return; }
    var back = hpRows.filter(function (x) { return x.prefix === pre && x.removed; })[0];
    if (back) back.removed = false; else hpRows.push({ prefix: pre, orig: null, removed: false });
    $("wz-hp-hex").value = ""; $("wz-hp-hex").removeAttribute("aria-invalid"); hpEdited();
  }
  function restoreFactory() {
    if (listState.ch && listState.ch.state === "damaged") {
      if (!window.confirm(lang() === "en" ? "The filter file is damaged. Switching the filter on restores the factory list and drops the entries in it. Go on?" : "Die Filterdatei ist beschädigt. Mit dem Einschalten des Filters kommt die Werksliste zurück, die bisherigen Einträge gehen verloren. Fortfahren?")) return;
      session.send("filter", "on").then(function (r) {
        if (r.kind !== "reply") { listResult("Der Repeater hat set filter on nicht angenommen.", "The repeater did not accept set filter on.", "err"); return; }
        return readLists();
      });
      return;
    }
    var want = cli.FACTORY_CHANNELS.map(function (c) { return { name: c[0], hops: c[1] }; });
    chRows = chRows.filter(function (r) { return r.orig; }).map(function (r) {
      var w = want.filter(function (x) { return x.name === r.name; })[0];
      r.removed = !w; if (w) r.hops = w.hops; return r;
    });
    want.forEach(function (w) { if (!chRows.some(function (r) { return r.name === w.name; })) chRows.push({ name: w.name, hops: w.hops, orig: null, removed: false }); });
    chEdited();
  }
  renderLists();
  $("wz-ch-addbtn").addEventListener("click", addChannel);
  $("wz-ch-name").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); addChannel(); } });
  $("wz-ch-rule").addEventListener("change", function () { $("wz-ch-hops").disabled = this.value !== "hops"; if (this.value === "hops" && !$("wz-ch-hops").value) $("wz-ch-hops").value = "3"; });
  $("wz-hp-addbtn").addEventListener("click", addHop);
  $("wz-hp-hex").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); addHop(); } });
  $("wz-ch-reread").addEventListener("click", readLists);
  $("wz-ch-factory").addEventListener("click", restoreFactory);

  function readState() {
    if (!session) return;
    var st = $("wz-read-status"), body = $("wz-state");
    $("wz-read-btn").disabled = true; set(st, "Lese den Ist-Zustand.", "Reading the current state.");
    cli.readState(session).then(function (state) {
      body.textContent = "";
      Object.keys(state).forEach(function (k) {
        var tr = document.createElement("tr"), a = document.createElement("td"), b = document.createElement("td");
        a.textContent = cli.getLine(k) || k.replace(/\./g, " ");
        b.textContent = state[k].text !== null ? state[k].text : state[k].kind;
        tr.appendChild(a); tr.appendChild(b); body.appendChild(tr);
      });
      $("wz-state-box").hidden = false; set(st, "Gelesen.", "Read.", "ok"); flow(4, "done");
    }, function (e) { set(st, "Fehler beim Lesen: " + e.message, "Error while reading: " + e.message, "err"); })
      .then(function () { $("wz-read-btn").disabled = !session; });
  }

  // ---- start ----
  if (!dfu || !cli) return;
  if (!hasSerial) { $("wz-nobrowser").hidden = false; $("wz-flash-btn").disabled = true; $("wz-cli-btn").disabled = true; }
  // ---- map picker for lat/lon (Leaflet, self-hosted in assets/leaflet/). OSM tiles load only after the click on "Show map". ----
  var map = null, marker = null, mapShown = false;
  var fLat = $("wz-form").elements.lat, fLon = $("wz-form").elements.lon;
  function fire(el) { el.dispatchEvent(new Event("input", { bubbles: true })); }   // keeps updateName and the disabled Write button in step
  function geoError(de, en) {
    var e = $("wz-geo-error"); e.hidden = !de; e.textContent = "";
    if (de) e.appendChild(bi(de, en));
  }
  function fieldPoint() {
    var la = cli.validate("lat", fLat.value.trim()), lo = cli.validate("lon", fLon.value.trim());
    if (!fLat.value.trim() || !fLon.value.trim() || !la.ok || !lo.ok) return null;
    return [parseFloat(fLat.value), parseFloat(fLon.value)];
  }
  function geoUi() {
    var has = !!(fLat.value.trim() || fLon.value.trim());
    $("wz-geo-clear").hidden = !has;
    $("wz-geo-public").hidden = !(fLat.value.trim() && fLon.value.trim());
  }
  function setFields(lat, lon) {   // map to fields: rounded to 5 decimals
    fLat.value = cli.coordText(lat, 90); fLon.value = cli.coordText(lon, 180);
    fire(fLat); fire(fLon);
  }
  function placeMarker(pt, zoom) {
    if (!map) return;
    if (!marker) {
      marker = L.marker(pt, { draggable: true }).addTo(map);
      marker.on("dragend", function () { var p = marker.getLatLng().wrap(); setFields(p.lat, p.lng); });
    } else marker.setLatLng(pt);
    if (zoom) map.setView(pt, zoom);
  }
  function openMap() {
    if (!window.L) { geoError("Die Kartenbibliothek konnte nicht geladen werden. Tippe die Zahlen ein.", "The map library could not be loaded. Type the numbers instead."); return; }
    $("wz-map").hidden = false; mapShown = true; $("wz-map-btn").setAttribute("aria-expanded", "true");
    set($("wz-map-btn"), "Karte verbergen", "Hide map");
    $("wz-map-privacy").hidden = true;
    var pt = fieldPoint();
    if (!map) {
      map = L.map("wz-map").setView(pt || [51, 10], pt ? 13 : 5);
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19,
        attribution: '\u00a9 <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors' }).addTo(map);
      map.on("click", function (e) { var p = e.latlng.wrap(); placeMarker(p); setFields(p.lat, p.lng); });
    }
    map.invalidateSize();
    if (pt) placeMarker(pt, 13);
  }
  function closeMap() {
    $("wz-map").hidden = true; mapShown = false; $("wz-map-btn").setAttribute("aria-expanded", "false");
    set($("wz-map-btn"), "Karte anzeigen", "Show map");
    $("wz-map-privacy").hidden = false;
  }
  function here() {
    geoError("");
    if (!navigator.geolocation) { geoError("Dieser Browser kann den Standort nicht bestimmen. Klicke auf die Karte oder tippe die Zahlen ein.", "This browser cannot locate you. Click the map or type the numbers instead."); return; }
    navigator.geolocation.getCurrentPosition(function (pos) {
      setFields(pos.coords.latitude, pos.coords.longitude);
      var pt = fieldPoint();
      if (pt && mapShown) placeMarker(pt, 15);
    }, function () { geoError("Der Browser hat den Standort nicht freigegeben. Klicke auf die Karte oder tippe die Zahlen ein.", "The browser did not share the location. Click the map or type the numbers instead."); }, { enableHighAccuracy: false, timeout: 15000 });
  }
  function onFieldInput() {
    geoUi();
    var pt = fieldPoint();
    if (map && pt) { if (!marker) placeMarker(pt); else marker.setLatLng(pt); if (mapShown) map.panTo(pt); }
    else if (marker && !(fLat.value.trim() || fLon.value.trim())) { map.removeLayer(marker); marker = null; }
  }
  $("wz-map-btn").addEventListener("click", function () { if (mapShown) closeMap(); else openMap(); });
  $("wz-here-btn").addEventListener("click", here);
  $("wz-geo-clear").addEventListener("click", function () { fLat.value = ""; fLon.value = ""; fire(fLat); fire(fLon); geoError(""); });
  fLat.addEventListener("input", onFieldInput); fLon.addEventListener("input", onFieldInput);
  geoUi();

  $("wz-board-sel").addEventListener("change", fillVersions);
  $("wz-version-sel").addEventListener("change", pick);
  $("wz-flash-btn").addEventListener("click", flash);
  $("wz-abort-btn").addEventListener("click", function () { if (flashing) flashing.abort(); });
  $("wz-cli-btn").addEventListener("click", connect);
  $("wz-plan-btn").addEventListener("click", plan);
  $("wz-apply-btn").addEventListener("click", apply);
  $("wz-read-btn").addEventListener("click", readState);
  $("wz-name").addEventListener("input", updateName);
  $("wz-form").elements.lat.addEventListener("input", updateName);
  $("wz-form").elements.lon.addEventListener("input", updateName);
  $("wz-form").addEventListener("input", function () { $("wz-apply-btn").disabled = true; });
  $("wz-form").addEventListener("submit", function (e) { e.preventDefault(); plan(); });
  loadList();
})();
