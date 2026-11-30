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
    var reader = null, text = "", waiter = null, loop = null, enc = new TextEncoder(), dec = new TextDecoder();
    function wake() { if (waiter) { var w = waiter; waiter = null; w(); } }
    function wait(ms) { return new Promise(function (ok) { waiter = ok; setTimeout(wake, ms); }); }
    return {
      open: function () {
        return port.open({ baudRate: 115200 }).then(function () {
          reader = port.readable.getReader();
          loop = (async function () {
            try { for (;;) { var r = await reader.read(); if (r.done) break; text += dec.decode(r.value, { stream: true }); wake(); } } catch (e) {}
          })();
        });
      },
      writeLine: function (t) {
        var w = port.writable.getWriter();
        return w.write(enc.encode(t + "\r")).finally(function () { w.releaseLock(); });
      },
      readLines: async function (ms) {
        if (!text) { if (ms <= 0) return []; await wait(ms); if (!text) return []; }
        for (;;) { var before = text.length; await wait(100); if (text.length === before) break; }
        var lines = text.split(/\r\n|\r|\n/).filter(function (l) { return l !== ""; }); text = "";
        return lines;
      },
      close: async function () {
        if (reader) { try { await reader.cancel(); } catch (e) {} await loop; reader.releaseLock(); reader = null; }
        try { await port.close(); } catch (e) {}
      }
    };
  }
  function closeCli() {
    var t = cliPort; cliPort = null; session = null;
    $("wz-apply-btn").disabled = true; $("wz-read-btn").disabled = true;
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
      $("wz-read-btn").disabled = false; plan();
    }, function (e) {
      if (cancelled(e)) set(st, "Kein Port gewählt.", "No port picked.", "err");
      else set(st, "Der Port lässt sich nicht öffnen (" + e.message + "). Ist er in einem anderen Programm offen?",
        "Cannot open the port (" + e.message + "). Is it open in another program?", "err");
    });
  }
  function settings() {
    var f = $("wz-form").elements, s = {}, v = function (n) { return f[n].value.trim(); };
    if (v("nick")) s.name = { nick: v("nick"), version: current ? current.version : "" };
    ["lat", "lon", "tx", "advert.interval", "flood.advert.interval", "repeat", "filter", "flood.max", "flood.max.advert",
      "flood.max.unscoped", "fuota.auto", "fuota.relay"].forEach(function (k) { if (v(k)) s[k] = v(k); });
    if (v("freq") || v("bw") || v("sf") || v("cr")) s.radio = { freq: v("freq"), bw: v("bw"), sf: v("sf"), cr: v("cr") };
    return s;
  }
  function updateName() {
    var ver = current ? current.version : "", nick = $("wz-nick").value.trim(), pv = $("wz-name-preview");
    document.querySelectorAll(".wz-nickmax").forEach(function (b) { b.textContent = String(cli.maxNickLength(ver)); });
    $("wz-nick").maxLength = cli.maxNickLength(ver);
    if (!nick) { pv.textContent = ""; pv.appendChild(bi("FUOTA <Spitzname> " + ver, "FUOTA <nickname> " + ver)); return; }
    var r = cli.buildName(nick, ver);
    pv.textContent = r.ok ? r.value : "";
    if (!r.ok) pv.appendChild(bi(r.error.de, r.error.en));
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
      if (res.ok) { set(st, "Alle Befehle angenommen. Weiter mit Schritt 4.", "All commands accepted. Go on with step 4.", "ok"); flow(3, "done"); flow(4, "on"); }
      else if (res.stage === "probe") set(st, res.error.de, res.error.en, "err");
      else if (res.stage === "verify") set(st, "advert.interval: erwartet " + res.expected + ", gelesen " + res.got + ". Setze den Wert noch einmal.",
        "advert.interval: expected " + res.expected + ", read " + res.got + ". Set the value once more.", "err");
      else if (res.stage === "send") set(st, "Der Repeater hat " + res.step.line + " nicht angenommen. Die Befehle danach sind nicht gesendet.",
        "The repeater did not accept " + res.step.line + ". The commands after it were not sent.", "err");
      else set(st, "Bitte die markierten Felder korrigieren.", "Please correct the marked fields.", "err");
    }).then(function () { $("wz-apply-btn").disabled = !session; });
  }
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
  $("wz-board-sel").addEventListener("change", fillVersions);
  $("wz-version-sel").addEventListener("change", pick);
  $("wz-flash-btn").addEventListener("click", flash);
  $("wz-abort-btn").addEventListener("click", function () { if (flashing) flashing.abort(); });
  $("wz-cli-btn").addEventListener("click", connect);
  $("wz-plan-btn").addEventListener("click", plan);
  $("wz-apply-btn").addEventListener("click", apply);
  $("wz-read-btn").addEventListener("click", readState);
  $("wz-nick").addEventListener("input", updateName);
  $("wz-form").addEventListener("input", function () { $("wz-apply-btn").disabled = true; });
  $("wz-form").addEventListener("submit", function (e) { e.preventDefault(); plan(); });
  loadList();
})();
