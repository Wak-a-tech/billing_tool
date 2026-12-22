/* Générateur de devis et factures WAK — 100 % navigateur, aucune dépendance réseau. */
(function () {
  "use strict";

  // ---------------------------------------------------------------------------
  // Stockage
  // ---------------------------------------------------------------------------
  // Les données partagées (compteur, préfixe, logo, entreprises, historique)
  // vivent sur le serveur (Cloudflare D1). Seules les préférences d'affichage
  // propres à chaque personne (devise, TVA, dernières sélections) restent dans
  // le localStorage du navigateur.
  var PREFS_KEY = "bt.prefs";

  function loadPrefs() {
    try {
      return JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") || {};
    } catch (e) {
      return {};
    }
  }
  function savePrefs(p) {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(p));
    } catch (e) {
      /* préférence non mémorisée : sans conséquence */
    }
  }

  // État partagé, chargé depuis /api/state.
  var S = { user: "", nextSeq: 1, nextQuoteSeq: 1, quotes: [], prefix: "WAK", logo: null, issuers: [], clients: [] };

  function api(method, path, body) {
    return fetch("/api/" + path, {
      method: method,
      credentials: "same-origin",
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
      .catch(function () {
        // Session Cloudflare Access expirée (redirection bloquée) ou réseau coupé.
        throw new Error("connexion au serveur impossible — rechargez la page");
      })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return {};
          })
          .then(function (data) {
            if (!res.ok) {
              var err = new Error(data.error || "erreur serveur (" + res.status + ")");
              err.code = data.code;
              throw err;
            }
            return data;
          });
      });
  }

  function errMsg(e) {
    return e && e.message ? e.message : String(e);
  }

  // Notification non bloquante (remplace alert)
  var toastTimer = null;
  function toast(msg, kind) {
    var el = document.getElementById("toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "toast";
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = "toast show" + (kind ? " toast-" + kind : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.className = "toast";
    }, 3200);
  }

  // ---------------------------------------------------------------------------
  // Utilitaires
  // ---------------------------------------------------------------------------
  var $ = function (id) {
    return document.getElementById(id);
  };

  var moneyFmt = new Intl.NumberFormat("fr-FR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  var dateLongFmt = new Intl.DateTimeFormat("fr-FR", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });

  var DEVISES = {
    EUR: "€",
    USD: "$",
    GBP: "£",
    CHF: "CHF",
  };

  function deviseSymbol(cur) {
    return DEVISES[cur || $("devise").value] || "€";
  }
  // Les polices embarquées dans le PDF n'ont pas de glyphe pour l'espace fine
  // insécable (U+202F) ni l'espace insécable (U+00A0) utilisées par Intl en
  // français : on les remplace par une espace normale.
  function normSpace(s) {
    return String(s).replace(/[\u00a0\u202f\u2009\u2007]/g, " ");
  }
  function fmtNumber(n) {
    return normSpace(moneyFmt.format(Number(n) || 0));
  }
  function fmtMoney(n, cur) {
    return fmtNumber(n) + " " + deviseSymbol(cur);
  }

  function pad4(n) {
    return String(n).padStart(4, "0");
  }

  function parseDate(str) {
    var m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec((str || "").trim());
    if (!m) return null;
    var d = new Date(+m[3], +m[2] - 1, +m[1]);
    if (d.getFullYear() !== +m[3] || d.getMonth() !== +m[2] - 1 || d.getDate() !== +m[1]) return null;
    return d;
  }
  function fmtDateInput(d) {
    return (
      String(d.getDate()).padStart(2, "0") +
      "/" +
      String(d.getMonth() + 1).padStart(2, "0") +
      "/" +
      d.getFullYear()
    );
  }
  function toIsoDate(d) {
    return (
      d.getFullYear() +
      "-" +
      String(d.getMonth() + 1).padStart(2, "0") +
      "-" +
      String(d.getDate()).padStart(2, "0")
    );
  }
  function fromIsoDate(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || "");
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }
  function fmtDateLong(d) {
    return dateLongFmt.format(d);
  }
  function addMonths(d, n) {
    var r = new Date(d.getTime());
    var day = r.getDate();
    r.setMonth(r.getMonth() + n);
    if (r.getDate() < day) r.setDate(0); // reste en fin de mois si débordement
    return r;
  }

  // Masque de saisie jj/mm/aaaa
  function attachDateMask(input) {
    input.addEventListener("input", function () {
      var v = input.value.replace(/\D/g, "").slice(0, 8);
      var out = v;
      if (v.length > 4) out = v.slice(0, 2) + "/" + v.slice(2, 4) + "/" + v.slice(4);
      else if (v.length > 2) out = v.slice(0, 2) + "/" + v.slice(2);
      input.value = out;
    });
  }

  function compactIban(s) {
    return String(s || "").replace(/\s/g, "").toUpperCase();
  }
  // Clé de contrôle (modulo 97) : détecte les fautes de frappe.
  function validIban(s) {
    var v = compactIban(s);
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(v) || (v.slice(0, 2) === "FR" && v.length !== 27)) return false;
    var rest = 0;
    (v.slice(4) + v.slice(0, 4)).split("").forEach(function (c) {
      parseInt(c, 36).toString().split("").forEach(function (d) {
        rest = (rest * 10 + Number(d)) % 97;
      });
    });
    return rest === 1;
  }
  function isTransfer(method) {
    return /virement/i.test(method || "");
  }

  function uid() {
    return "e" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  // ---------------------------------------------------------------------------
  // Logo
  // ---------------------------------------------------------------------------
  // pdfmake n'accepte que des images PNG/JPEG en dataURL. On normalise donc
  // tout fichier choisi (PNG, JPG, WEBP, GIF, SVG…) en PNG via un canvas.
  var logoData = null; // { dataUrl:pngDataURL, w:Number, h:Number }, partagé via le serveur

  function renderLogo() {
    var img = $("logoPreview");
    var ph = $("logoPlaceholder");
    if (!logoData) {
      img.classList.add("hidden");
      ph.classList.remove("hidden");
      img.removeAttribute("src");
      return;
    }
    ph.classList.add("hidden");
    img.classList.remove("hidden");
    img.src = logoData.dataUrl;
  }

  // Charge un fichier image et le rasterise en PNG (max ~1400 px de large).
  function fileToPng(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = function () {
        reject(new Error("lecture du fichier impossible"));
      };
      reader.onload = function () {
        var src = String(reader.result);
        var image = new Image();
        image.onload = function () {
          var w = image.naturalWidth || image.width || 400;
          var h = image.naturalHeight || image.height || 200;
          var maxW = 1000;
          if (w > maxW) {
            h = Math.round((h * maxW) / w);
            w = maxW;
          }
          var canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          var ctx = canvas.getContext("2d");
          ctx.drawImage(image, 0, 0, w, h);
          try {
            resolve({ dataUrl: canvas.toDataURL("image/png"), w: w, h: h });
          } catch (err) {
            reject(err);
          }
        };
        image.onerror = function () {
          reject(new Error("format d'image non reconnu"));
        };
        image.src = src;
      };
      reader.readAsDataURL(file);
    });
  }

  $("logoDrop").addEventListener("click", function () {
    $("logoInput").click();
  });
  $("logoInput").addEventListener("change", function (e) {
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    fileToPng(file)
      .then(function (result) {
        return api("PUT", "settings/logo", { value: result }).then(function () {
          logoData = result;
          renderLogo();
          toast("Logo enregistré.");
        });
      })
      .catch(function (err) {
        toast("Logo : " + (err && err.message ? err.message : "import impossible"), "error");
      });
  });
  $("logoClear").addEventListener("click", function () {
    if (!logoData) return;
    if (!confirm("Retirer le logo pour tout le monde ?")) return;
    api("PUT", "settings/logo", { value: null })
      .then(function () {
        logoData = null;
        $("logoInput").value = "";
        renderLogo();
      })
      .catch(function (e) {
        toast("Logo : " + errMsg(e), "error");
      });
  });

  // ---------------------------------------------------------------------------
  // Entreprises enregistrées (émetteur / client)
  // ---------------------------------------------------------------------------
  var ISSUER_FIELDS = [
    "raisonSociale",
    "rue",
    "cp",
    "ville",
    "pays",
    "formeJuridique",
    "capital",
    "siren",
    "siret",
    "rcs",
    "tvaIntra",
    "email",
    "telephone",
    "iban",
    "bic",
  ];
  var CLIENT_FIELDS = ["raisonSociale", "nomPrenom", "adresse", "telephone", "email", "siren"];

  function makeParty(cfg) {
    var list = [];
    var selectEl = $(cfg.selectId);

    function readForm() {
      var obj = {};
      cfg.fields.forEach(function (f) {
        obj[f] = $(cfg.prefix + f).value.trim();
      });
      return obj;
    }
    function writeForm(obj) {
      cfg.fields.forEach(function (f) {
        $(cfg.prefix + f).value = obj && obj[f] != null ? obj[f] : "";
      });
    }
    function refreshOptions(selectedId) {
      selectEl.innerHTML = '<option value="">— Nouvelle entreprise —</option>';
      list.forEach(function (item) {
        var o = document.createElement("option");
        o.value = item.id;
        o.textContent = item.raisonSociale || item.nomPrenom || "(sans nom)";
        selectEl.appendChild(o);
      });
      selectEl.value = selectedId || "";
    }

    selectEl.addEventListener("change", function () {
      var item = list.filter(function (x) {
        return x.id === selectEl.value;
      })[0];
      if (item) writeForm(item);
      else writeForm(null);
      persistSettings();
      recompute();
    });

    $(cfg.saveId).addEventListener("click", function () {
      var data = readForm();
      if (!data.raisonSociale && !data[cfg.fields[1]]) {
        toast("Renseignez au moins la raison sociale avant d'enregistrer.", "error");
        return;
      }
      if (data.iban && !validIban(data.iban)) {
        toast("IBAN invalide : vérifiez la saisie.", "error");
        return;
      }
      var id = selectEl.value || uid();
      api("PUT", "parties/" + encodeURIComponent(id), { kind: cfg.kind, data: data })
        .then(function () {
          var existing = list.filter(function (x) {
            return x.id === id;
          })[0];
          if (existing) Object.assign(existing, data);
          else list.push(Object.assign({ id: id }, data));
          refreshOptions(id);
          persistSettings();
          toast("Entreprise enregistrée.");
        })
        .catch(function (e) {
          toast("Enregistrement impossible : " + errMsg(e), "error");
        });
    });

    $(cfg.deleteId).addEventListener("click", function () {
      if (!selectEl.value) return;
      if (!confirm("Supprimer cette entreprise enregistrée (pour tout le monde) ?")) return;
      var id = selectEl.value;
      api("DELETE", "parties/" + encodeURIComponent(id))
        .then(function () {
          list = list.filter(function (x) {
            return x.id !== id;
          });
          refreshOptions("");
          writeForm(null);
          persistSettings();
          recompute();
        })
        .catch(function (e) {
          toast("Suppression impossible : " + errMsg(e), "error");
        });
    });

    return {
      refreshOptions: refreshOptions,
      writeForm: writeForm,
      readForm: readForm,
      selectEl: selectEl,
      // Remplit le formulaire depuis un document archivé, en resélectionnant
      // l'entreprise enregistrée du même nom si elle existe.
      load: function (obj) {
        writeForm(obj);
        var match = list.filter(function (x) {
          return x.raisonSociale && x.raisonSociale === obj.raisonSociale;
        })[0];
        selectEl.value = match ? match.id : "";
        // Les coordonnées bancaires à jour priment sur celles du document archivé.
        if (match && match.iban) {
          ["iban", "bic"].forEach(function (f) {
            $(cfg.prefix + f).value = match[f] || "";
          });
        }
      },
      // Remplace la liste par la version serveur en gardant la sélection si
      // l'entreprise existe toujours (sans toucher au formulaire en cours).
      setList: function (newList) {
        list = newList.slice();
        var still = list.some(function (x) {
          return x.id === selectEl.value;
        });
        refreshOptions(still ? selectEl.value : "");
      },
    };
  }

  var issuer = makeParty({
    kind: "issuer",
    selectId: "issuerSelect",
    saveId: "issuerSave",
    deleteId: "issuerDelete",
    prefix: "i_",
    fields: ISSUER_FIELDS,
  });
  var client = makeParty({
    kind: "client",
    selectId: "clientSelect",
    saveId: "clientSave",
    deleteId: "clientDelete",
    prefix: "c_",
    fields: CLIENT_FIELDS,
  });

  // ---------------------------------------------------------------------------
  // Préférences locales (devise, TVA, dernières entreprises sélectionnées)
  // ---------------------------------------------------------------------------
  // Conditions reprises d'un document à l'autre (modifiables à chaque fois).
  var DEFAULT_TERMS = {
    paymentDelay: "30 jours à compter de la date de facture",
    paymentMethod: "Virement bancaire",
    legalTerms:
      "Pénalités de retard : taux de refinancement de la BCE majoré de 10 points, exigibles sans rappel.\n" +
      "Indemnité forfaitaire pour frais de recouvrement en cas de retard : 40 €.\n" +
      "Pas d'escompte pour paiement anticipé.",
    mentions: "",
  };

  function persistSettings() {
    var terms = {};
    Object.keys(DEFAULT_TERMS).forEach(function (f) {
      terms[f] = $(f).value;
    });
    savePrefs({
      mode: mode,
      terms: terms,
      accent: accent,
      devise: $("devise").value,
      tvaNonApplicable: $("tvaNonApplicable").checked,
      issuerId: issuer.selectEl.value,
      clientId: client.selectEl.value,
    });
  }

  // ---------------------------------------------------------------------------
  // Lignes de facturation
  // ---------------------------------------------------------------------------
  var TVA_RATES = [
    { v: "20", label: "20 %" },
    { v: "10", label: "10 %" },
    { v: "5.5", label: "5,5 %" },
    { v: "2.1", label: "2,1 %" },
  ];

  function numberInput(cls, placeholder, value) {
    var el = document.createElement("input");
    el.type = "number";
    el.min = "0";
    el.step = "any";
    el.placeholder = placeholder;
    el.value = value != null ? value : "";
    el.className = cls;
    return el;
  }

  function addLine(data) {
    data = data || {};
    var row = document.createElement("div");
    row.className = "line-row";

    var desc = document.createElement("textarea");
    desc.rows = 1;
    desc.maxLength = 2000;
    desc.placeholder = "Description";
    desc.setAttribute("aria-label", "Description");
    desc.value = data.description || "";
    desc.className = "desc-cell";

    var qty = numberInput("qty-cell", "0", data.qty);
    qty.setAttribute("aria-label", "Quantité");

    var unit = document.createElement("input");
    unit.type = "text";
    unit.setAttribute("list", "unitList");
    unit.setAttribute("aria-label", "Unité");
    unit.placeholder = "unité";
    unit.maxLength = 30;
    unit.value = data.unit || "";
    unit.className = "unit-cell";

    var pu = numberInput("pu-cell", "0.00", data.pu);
    pu.setAttribute("aria-label", "Prix unitaire HT");

    var discount = numberInput("discount-cell", "0", data.discount || null);
    discount.max = "100";
    discount.setAttribute("aria-label", "Remise en pourcentage");

    var tvaWrap = document.createElement("div");
    tvaWrap.className = "tva-cell";
    var tva = document.createElement("select");
    TVA_RATES.forEach(function (r) {
      var o = document.createElement("option");
      o.value = r.v;
      o.textContent = r.label;
      tva.appendChild(o);
    });
    tva.value = data.tva || "20";
    tvaWrap.appendChild(tva);

    var optWrap = document.createElement("label");
    optWrap.className = "opt-cell only-quote";
    optWrap.title = "Prix à l'unité, facturé selon les quantités réelles et hors total du devis";
    var opt = document.createElement("input");
    opt.type = "checkbox";
    opt.checked = !!data.option;
    opt.setAttribute("aria-label", "En option");
    var optText = document.createElement("span");
    optText.textContent = "En option";
    optWrap.append(opt, optText);
    opt.addEventListener("change", recompute);

    var amount = document.createElement("div");
    amount.className = "amount";
    amount.textContent = fmtMoney(0);

    var del = document.createElement("button");
    del.type = "button";
    del.className = "line-del";
    del.setAttribute("aria-label", "Supprimer la ligne");
    del.textContent = "✕";
    del.addEventListener("click", function () {
      row.remove();
      recompute();
    });

    // La zone s'agrandit avec le texte ; on peut aussi l'étirer à la main.
    function growDesc() {
      if (desc.scrollHeight > desc.clientHeight) desc.style.height = desc.scrollHeight + 2 + "px";
    }
    desc.addEventListener("input", growDesc);

    [desc, qty, pu, discount].forEach(function (el) {
      el.addEventListener("input", recompute);
    });
    tva.addEventListener("change", recompute);

    row.append(desc, qty, unit, pu, discount, tvaWrap, optWrap, amount, del);
    row._sync = function () {
      var quoted = opt.checked && mode === "quote";
      row.classList.toggle("is-option", opt.checked);
      desc.title = opt.checked ? "Option du devis" : "";
      qty.disabled = quoted;
    };
    row._get = function () {
      return {
        description: desc.value.trim(),
        // Une option n'a pas de quantité au devis : seulement à la facturation.
        qty: opt.checked && mode === "quote" ? 0 : parseFloat(qty.value) || 0,
        option: opt.checked,
        unit: unit.value.trim(),
        pu: parseFloat(pu.value) || 0,
        discount: Math.min(100, Math.max(0, parseFloat(discount.value) || 0)),
        tva: parseFloat(tva.value) || 0,
        _amountEl: amount,
      };
    };
    $("linesBody").appendChild(row);
    growDesc();
    recompute();
  }

  function getLines() {
    return Array.prototype.map.call($("linesBody").children, function (row) {
      return row._get();
    });
  }

  // ---------------------------------------------------------------------------
  // Calcul des totaux
  // ---------------------------------------------------------------------------
  function computeTotals() {
    return computeTotalsFrom(getLines(), $("tvaNonApplicable").checked);
  }

  function computeTotalsFrom(lines, noTva) {
    var subtotal = 0;
    var tvaByRate = {};

    lines.forEach(function (l) {
      var amt = l.qty * l.pu * (1 - (l.discount || 0) / 100);
      l._amount = amt;
      subtotal += amt;
      if (!noTva && l.tva > 0 && !(l.option && !l.qty)) {
        tvaByRate[l.tva] = (tvaByRate[l.tva] || 0) + amt * (l.tva / 100);
      }
    });

    var tvaTotal = Object.keys(tvaByRate).reduce(function (s, k) {
      return s + tvaByRate[k];
    }, 0);
    var total = noTva ? subtotal : subtotal + tvaTotal;

    return {
      noTva: noTva,
      lines: lines,
      subtotal: subtotal,
      tvaByRate: tvaByRate,
      tvaTotal: tvaTotal,
      total: total,
    };
  }

  function recompute() {
    Array.prototype.forEach.call($("linesBody").children, function (row) {
      row._sync();
    });
    var t = computeTotals();
    t.lines.forEach(function (l) {
      if (l._amountEl) l._amountEl.textContent = l.option && mode === "quote" ? "Hors total" : fmtMoney(l._amount);
    });

    // aperçu totaux
    var box = $("totalsPreview");
    box.innerHTML = "";
    function trow(label, value, cls) {
      var d = document.createElement("div");
      d.className = "t-row" + (cls ? " " + cls : "");
      var a = document.createElement("span");
      a.textContent = label;
      var b = document.createElement("span");
      b.textContent = value;
      d.append(a, b);
      box.appendChild(d);
    }
    if (t.noTva) {
      trow("Sous-total", fmtMoney(t.subtotal));
      trow("Total", fmtMoney(t.total));
    } else {
      trow("Sous-total HT", fmtMoney(t.subtotal));
      Object.keys(t.tvaByRate)
        .sort(function (a, b) {
          return b - a;
        })
        .forEach(function (rate) {
          trow("TVA " + String(rate).replace(".", ",") + " %", fmtMoney(t.tvaByRate[rate]));
        });
      trow("Total TTC", fmtMoney(t.total));
    }
    if (mode === "invoice") trow("Montant dû", fmtMoney(t.total), "grand");
    if (t.noTva) {
      var m = document.createElement("div");
      m.className = "t-mention";
      m.textContent = "TVA non applicable, art. 293 B du CGI";
      box.appendChild(m);
    }
    renderMilestones();
  }

  // ---------------------------------------------------------------------------
  // Échéancier de facturation (devis)
  // ---------------------------------------------------------------------------
  var MS_LABELS = { acompte: "Acompte", intermediaire: "Facturation intermédiaire", solde: "Solde", options: "Options et variables" };
  var MS_ORDER = { acompte: 0, intermediaire: 1, solde: 2, options: 3 };

  function round2(n) {
    return Math.round((n + Number.EPSILON) * 100) / 100;
  }

  // Libellés des étapes, numérotées s'il y en a plusieurs du même type.
  function milestoneLabels(milestones) {
    return milestones.map(function (m) {
      var same = milestones.filter(function (x) {
        return x.type === m.type;
      });
      return MS_LABELS[m.type] + (same.length > 1 ? " " + (same.indexOf(m) + 1) : "");
    });
  }

  // Montant HT par taux de TVA (clé "0" quand la TVA n'est pas applicable),
  // sans les options : elles s'ajoutent au devis, sans en faire partie.
  function htByRate(lines, noTva) {
    var out = {};
    lines.forEach(function (l) {
      if (l.option) return;
      var k = noTva ? "0" : String(l.tva);
      out[k] = (out[k] || 0) + l.qty * l.pu * (1 - (l.discount || 0) / 100);
    });
    Object.keys(out).forEach(function (k) {
      out[k] = round2(out[k]);
    });
    return out;
  }

  // Calcule chaque échéance (HT, TTC, répartition par taux de TVA) au prorata
  // du devis. `gap` : part du total HT que l'échéancier ne couvre pas.
  function computeSchedule(milestones, lines, noTva) {
    var base = htByRate(lines, noTva);
    var rates = Object.keys(base);
    var total = round2(
      rates.reduce(function (s, k) {
        return s + base[k];
      }, 0)
    );
    var hts = milestones.map(function (m) {
      if (m.mode === "rest" || m.type === "options") return 0;
      return round2(m.mode === "percent" ? (total * m.value) / 100 : m.value);
    });
    var gap = round2(
      total -
        hts.reduce(function (s, h) {
          return s + h;
        }, 0)
    );
    var restIdx = milestones.findIndex(function (m) {
      return m.mode === "rest";
    });
    // Dernière étape chiffrée (les options n'ont pas de montant prévu).
    var last = milestones.reduce(function (r, m, i) {
      return m.type === "options" ? r : i;
    }, -1);
    if (restIdx >= 0 && gap > 0) {
      hts[restIdx] = gap;
      gap = 0;
    } else if (restIdx < 0 && last >= 0 && Math.abs(gap) <= 0.01 * milestones.length + 0.001) {
      hts[last] = round2(hts[last] + gap); // centimes d'arrondi des pourcentages
      gap = 0;
    }
    var items = milestones.map(function (m, i) {
      var shares = {};
      var left = hts[i];
      rates.forEach(function (k, j) {
        var part = j === rates.length - 1 ? round2(left) : total ? round2((hts[i] * base[k]) / total) : 0;
        shares[k] = part;
        left -= part;
      });
      var ttc = rates.reduce(function (s, k) {
        return s + shares[k] * (1 + Number(k) / 100);
      }, 0);
      return { m: m, ht: hts[i], ttc: ttc, shares: shares, percent: total ? (hts[i] / total) * 100 : 0 };
    });
    return { items: items, total: total, gap: gap, restEmpty: restIdx >= 0 && hts[restIdx] <= 0 };
  }

  function fmtPercent(n) {
    return normSpace(new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 2 }).format(n)) + " %";
  }

  function msRows() {
    return Array.prototype.slice.call($("msBody").children);
  }
  // Lignes d'échéancier telles que saisies (date null si invalide).
  function getMilestones() {
    return msRows().map(function (row) {
      return row._get();
    });
  }

  // `saved` : étape d'un devis existant (son identifiant est conservé).
  function addMilestone(type, saved) {
    var rows = msRows();
    var emission = parseDate($("dateEmission").value) || new Date();
    var data = {
      id: uid(),
      type: type,
      date: fmtDateInput(type === "acompte" ? emission : addMonths(emission, rows.length || 1)),
      mode: { solde: "rest", options: "usage" }[type] || "percent",
      value: type === "solde" || type === "options" ? "" : 30,
    };
    if (saved) {
      data.id = saved.id;
      data.date = fmtDateInput(fromIsoDate(saved.date));
      data.mode = type === "options" ? "usage" : saved.mode;
      data.value = saved.value || "";
    }

    var row = document.createElement("div");
    row.className = "ms-row";
    var label = document.createElement("strong");

    var date = document.createElement("input");
    date.type = "text";
    date.inputMode = "numeric";
    date.maxLength = 10;
    date.placeholder = "jj/mm/aaaa";
    date.value = data.date;
    date.setAttribute("aria-label", "Date de facturation");
    attachDateMask(date);

    var value = numberInput("", "0", data.value);
    value.setAttribute("aria-label", "Part à facturer");

    var modeSel = document.createElement("select");
    modeSel.setAttribute("aria-label", "Unité de la part");
    [["percent", "%"], ["amount", "€ HT"]]
      .concat(type === "solde" ? [["rest", "Le reste"]] : type === "options" ? [["usage", "Au réel"]] : [])
      .forEach(function (o) {
        var opt = document.createElement("option");
        opt.value = o[0];
        opt.textContent = o[1];
        modeSel.appendChild(opt);
      });
    modeSel.value = data.mode;
    modeSel.disabled = type === "options";

    var ht = document.createElement("span");
    ht.className = "num";
    var ttc = document.createElement("span");
    ttc.className = "num ms-ttc";

    var del = document.createElement("button");
    del.type = "button";
    del.className = "line-del";
    del.setAttribute("aria-label", "Supprimer l'étape");
    del.textContent = "✕";
    del.addEventListener("click", function () {
      row.remove();
      renderMilestones();
    });

    date.addEventListener("input", renderMilestones);
    value.addEventListener("input", renderMilestones);
    modeSel.addEventListener("change", function () {
      if (modeSel.value === "rest") value.value = "";
      renderMilestones();
    });

    row.append(label, date, value, modeSel, ht, ttc, del);
    row._get = function () {
      var d = parseDate(date.value);
      return {
        id: data.id,
        type: type,
        date: d ? toIsoDate(d) : null,
        mode: modeSel.value,
        value: modeSel.value === "rest" || type === "options" ? 0 : parseFloat(value.value) || 0,
      };
    };
    row._show = function (name, item) {
      label.textContent = name;
      ht.textContent = type === "options" ? "Hors total" : fmtMoney(item.ht);
      ttc.textContent = type === "options" ? "" : fmtMoney(item.ttc);
      value.disabled = modeSel.value === "rest" || type === "options";
      var amountOpt = modeSel.querySelector('option[value="amount"]');
      amountOpt.textContent = deviseSymbol() + ($("tvaNonApplicable").checked ? "" : " HT");
    };
    row._type = type;

    // Ordre : acompte, intermédiaires, solde, options.
    var next = rows.filter(function (r) {
      return MS_ORDER[r._type] > MS_ORDER[type];
    })[0];
    $("msBody").insertBefore(row, next || null);
    renderMilestones();
  }

  // Erreur bloquante de l'échéancier, ou null s'il est vide ou cohérent.
  function scheduleError(ms, sch, lines) {
    if (!ms.length) return null;
    if (ms.some(function (m) { return !m.date; })) return "date de facturation invalide (jj/mm/aaaa).";
    if (ms.some(function (m) { return m.mode !== "rest" && m.type !== "options" && (m.value <= 0 || (m.mode === "percent" && m.value > 100)); }))
      return "indiquez une part pour chaque étape.";
    if (ms.some(function (m) { return m.type === "options"; }) && !lines.some(function (l) { return l.option; }))
      return "cochez « Option » sur au moins une ligne, ou supprimez l'étape « Options et variables ».";
    if (sch.gap < 0) return "les étapes dépassent le total du devis de " + fmtMoney(-sch.gap) + ".";
    if (sch.gap > 0) return "il reste " + fmtMoney(sch.gap) + " à répartir.";
    if (sch.restEmpty) return "il ne reste rien à facturer pour le solde. Pour facturer les options à une autre date, utilisez l'étape « Options ».";
    return null;
  }

  function currentSchedule() {
    var ms = getMilestones();
    var lines = getLines();
    var sch = computeSchedule(ms, lines, $("tvaNonApplicable").checked);
    return { ms: ms, sch: sch, error: scheduleError(ms, sch, lines) };
  }

  function renderMilestones() {
    var cur = currentSchedule();
    var labels = milestoneLabels(cur.ms);
    msRows().forEach(function (row, i) {
      row._show(labels[i], cur.sch.items[i]);
    });
    $("msBody").parentElement.classList.toggle("no-tva-ms", $("tvaNonApplicable").checked);
    $("msHead").classList.toggle("hidden", !cur.ms.length);
    var has = function (type) {
      return cur.ms.some(function (m) {
        return m.type === type;
      });
    };
    $("addAcompte").disabled = has("acompte");
    $("addSolde").disabled = has("solde");
    var st = $("msStatus");
    var empty = !cur.ms.length;
    var bad = !empty && cur.sch.total > 0 && cur.error;
    st.classList.toggle("bad", !!bad);
    st.textContent = empty
      ? "Sans étape, le devis sera facturé en une seule fois."
      : bad
        ? "À corriger : " + cur.error
        : cur.sch.total > 0
          ? "L'échéancier couvre 100 % du devis" + (has("options") ? ", options en plus." : ".")
          : "Les montants s'afficheront une fois les lignes chiffrées.";
  }

  ["Acompte", "Inter", "Solde", "Options"].forEach(function (n) {
    $("add" + n).addEventListener("click", function () {
      addMilestone({ Acompte: "acompte", Inter: "intermediaire", Solde: "solde", Options: "options" }[n]);
    });
  });

  // ---------------------------------------------------------------------------
  // Couleur du devis
  // ---------------------------------------------------------------------------
  // Roue chromatique : l'angle donne la teinte, la distance au centre la
  // saturation, le curseur la luminosité (modèle TSV).
  var accent = "#1f4e79";
  var hsv = { h: 0, s: 0, v: 1 };

  function hexToRgb(hex) {
    return [1, 3, 5].map(function (i) {
      return parseInt(hex.slice(i, i + 2), 16);
    });
  }
  function rgbToHex(rgb) {
    return (
      "#" +
      rgb
        .map(function (c) {
          return Math.round(c).toString(16).padStart(2, "0");
        })
        .join("")
    );
  }
  function hexToHsv(hex) {
    var c = hexToRgb(hex).map(function (x) {
      return x / 255;
    });
    var max = Math.max.apply(null, c);
    var d = max - Math.min.apply(null, c);
    var h = 0;
    if (d) {
      if (max === c[0]) h = ((c[1] - c[2]) / d + 6) % 6;
      else if (max === c[1]) h = (c[2] - c[0]) / d + 2;
      else h = (c[0] - c[1]) / d + 4;
    }
    return { h: h * 60, s: max ? d / max : 0, v: max };
  }
  function hsvToHex(c) {
    return rgbToHex(
      [5, 3, 1].map(function (n) {
        var k = (n + c.h / 60) % 6;
        return 255 * c.v * (1 - c.s * Math.max(0, Math.min(k, 4 - k, 1)));
      })
    );
  }
  function mix(hex, target, part) {
    var b = hexToRgb(target);
    return rgbToHex(
      hexToRgb(hex).map(function (c, i) {
        return c + (b[i] - c) * part;
      })
    );
  }
  function luminance(hex) {
    var c = hexToRgb(hex).map(function (x) {
      x /= 255;
      return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  // Couleurs dérivées, lisibles quelle que soit la teinte choisie.
  function makeTheme(hex) {
    var ink = hex; // teinte pour du texte sur fond blanc : assombrie si trop claire
    while (1.05 / (luminance(ink) + 0.05) < 4.5) ink = mix(ink, "#000000", 0.08);
    var l = luminance(hex) + 0.05;
    // Blanc dès que le contraste le permet, sinon texte foncé.
    var white = 1.05 / l;
    var on = white >= 3.3 ? "#ffffff" : "#1c1c1a";
    return {
      fill: hex,
      on: on,
      ink: ink,
      tint: mix(hex, "#ffffff", 0.92),
      rule: mix(hex, "#ffffff", 0.75),
      soft: mix(hex, on, white >= 3.3 && white < 6 ? 0.95 : 0.8), // texte secondaire sur aplat
    };
  }

  function renderAccent() {
    $("colorSwatch").style.background = accent;
    var a = (hsv.h * Math.PI) / 180;
    $("colorDot").style.left = 50 + 50 * hsv.s * Math.sin(a) + "%";
    $("colorDot").style.top = 50 - 50 * hsv.s * Math.cos(a) + "%";
    $("colorDot").style.background = accent;
    $("colorWheel").style.setProperty("--shade", 1 - hsv.v);
    $("colorValue").value = Math.round(hsv.v * 100);
    if (document.activeElement !== $("colorHex")) $("colorHex").value = accent;
  }
  function setAccent(hex) {
    if (/^#[0-9a-f]{6}$/i.test(hex || "")) accent = hex.toLowerCase();
    hsv = hexToHsv(accent);
    renderAccent();
  }
  function pickAccent(change) {
    hsv = Object.assign({}, hsv, change);
    accent = hsvToHex(hsv);
    renderAccent();
  }
  function pickOnWheel(e) {
    var r = $("colorWheel").getBoundingClientRect();
    var x = (e.clientX - r.left) / (r.width / 2) - 1;
    var y = (e.clientY - r.top) / (r.height / 2) - 1;
    pickAccent({ h: ((Math.atan2(x, -y) * 180) / Math.PI + 360) % 360, s: Math.min(1, Math.hypot(x, y)) });
  }
  $("colorWheel").addEventListener("pointerdown", function (e) {
    e.preventDefault();
    $("colorWheel").setPointerCapture(e.pointerId);
    pickOnWheel(e);
  });
  $("colorWheel").addEventListener("pointermove", function (e) {
    if ($("colorWheel").hasPointerCapture(e.pointerId)) pickOnWheel(e);
  });
  $("colorWheel").addEventListener("pointerup", persistSettings);
  $("colorValue").addEventListener("input", function () {
    pickAccent({ v: Number($("colorValue").value) / 100 });
  });
  $("colorValue").addEventListener("change", persistSettings);
  $("colorHex").addEventListener("input", function () {
    var v = $("colorHex").value.trim().replace(/^#?/, "#");
    if (/^#[0-9a-f]{6}$/i.test(v)) setAccent(v);
  });
  $("colorHex").addEventListener("change", function () {
    $("colorHex").value = accent; // saisie incomplète : on revient à la couleur active
    persistSettings();
  });
  function toggleColorPanel(open) {
    $("colorPanel").classList.toggle("hidden", !open);
    $("colorToggle").setAttribute("aria-expanded", String(open));
  }
  $("colorToggle").addEventListener("click", function () {
    toggleColorPanel($("colorPanel").classList.contains("hidden"));
  });
  document.addEventListener("pointerdown", function (e) {
    if (!$("colorPicker").contains(e.target)) toggleColorPanel(false);
  });
  $("colorPicker").addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    toggleColorPanel(false);
    $("colorToggle").focus();
  });

  // ---------------------------------------------------------------------------
  // Mode devis / facture
  // ---------------------------------------------------------------------------
  var mode = "invoice";

  function setMode(m) {
    mode = m === "quote" ? "quote" : "invoice";
    var q = mode === "quote";
    document.body.dataset.mode = mode;
    $("modeQuote").setAttribute("aria-pressed", String(q));
    $("modeInvoice").setAttribute("aria-pressed", String(!q));
    $("dateEcheanceLabel").textContent = q ? "Valable jusqu'au" : "Date d'échéance";
    renderInvoiceNumber();
    recompute();
    if (!$("historyPanel").classList.contains("hidden")) loadHistory();
  }
  [["modeQuote", "quote"], ["modeInvoice", "invoice"]].forEach(function (x) {
    $(x[0]).addEventListener("click", function () {
      if (mode === x[1]) return;
      setMode(x[1]);
      persistSettings();
    });
  });

  // ---------------------------------------------------------------------------
  // Numéro de facture
  // ---------------------------------------------------------------------------
  // Le numéro affiché est le prochain numéro libre au moment du chargement.
  // Il n'est réellement attribué (par le serveur) qu'au clic sur « Générer » :
  // si l'associé génère une facture entre-temps, on reçoit le suivant.
  function normPrefix(p) {
    return String(p || "").trim().toUpperCase().replace(/[^A-Z0-9-]/g, "") || "WAK";
  }
  function currentInvoiceNumber() {
    var d = parseDate($("dateEmission").value) || new Date();
    if (mode === "quote" && editing) return quoteNumber({ number: editing.number, version: editing.version + 1 });
    return mode === "quote"
      ? S.prefix + "-D-" + d.getFullYear() + "-" + pad4(S.nextQuoteSeq)
      : S.prefix + "-" + d.getFullYear() + "-" + pad4(S.nextSeq);
  }
  // La version n'apparaît qu'à partir de la deuxième.
  function quoteNumber(q) {
    return q.number + (q.version > 1 ? " · v" + q.version : "");
  }
  function fileName(name, number) {
    return name + "_" + number.replace(" · ", "-") + ".pdf";
  }
  function renderInvoiceNumber() {
    $("btnGenerate").textContent =
      mode === "quote" && editing ? "Enregistrer la version " + (editing.version + 1) : "Générer";
    $("invoiceNumber").textContent = (mode === "quote" ? "Devis n°" : "Facture n°") + currentInvoiceNumber();
  }

  // ---------------------------------------------------------------------------
  // Construction du PDF (pdfmake)
  // ---------------------------------------------------------------------------
  function partyStackIssuer(p) {
    var g = function (f) {
      return String(p[f] || "").trim();
    };
    var lines = [];
    if (g("raisonSociale")) lines.push({ text: g("raisonSociale"), bold: true });
    if (g("rue")) lines.push(g("rue"));
    var cpVille = [g("cp"), g("ville")].filter(Boolean).join(" ");
    if (cpVille) lines.push(cpVille);
    if (g("pays")) lines.push(g("pays"));

    var legal = [];
    var fjCap = [];
    if (g("formeJuridique")) fjCap.push(g("formeJuridique"));
    if (g("capital")) {
      var capNum = parseFloat(String(g("capital")).replace(/\s/g, "").replace(",", "."));
      // Le capital social d'une société française est libellé en euros.
      var capTxt = isNaN(capNum) ? g("capital") : normSpace(moneyFmt.format(capNum)) + " €";
      fjCap.push("au capital de " + capTxt);
    }
    if (fjCap.length) legal.push(fjCap.join(" "));
    var siren = [];
    if (g("siren")) siren.push("SIREN " + g("siren"));
    if (g("siret")) siren.push("SIRET " + g("siret"));
    if (siren.length) legal.push(siren.join(" - "));
    if (g("rcs")) legal.push("RCS " + g("rcs"));
    if (g("tvaIntra")) legal.push("TVA intracommunautaire " + g("tvaIntra"));
    if (g("telephone")) lines.push(g("telephone"));
    if (g("email")) lines.push(g("email"));

    var stack = lines.map(function (l) {
      return typeof l === "string" ? { text: l } : l;
    });
    if (legal.length) {
      stack.push({ text: " ", margin: [0, 4, 0, 0] });
      legal.forEach(function (l) {
        stack.push({ text: l, color: "#333" });
      });
    }
    return stack;
  }

  function partyStackClient(p, title) {
    var g = function (f) {
      return String(p[f] || "").trim();
    };
    var stack = [{ text: title, bold: true, margin: [0, 0, 0, 2] }];
    if (g("raisonSociale")) stack.push({ text: g("raisonSociale") });
    if (g("nomPrenom")) stack.push({ text: g("nomPrenom") });
    if (g("adresse"))
      g("adresse")
        .split(/\n/)
        .forEach(function (l) {
          if (l.trim()) stack.push({ text: l.trim() });
        });
    if (g("telephone")) stack.push({ text: g("telephone") });
    if (g("email")) stack.push({ text: g("email") });
    if (g("siren")) stack.push({ text: "SIREN " + g("siren"), color: "#333" });
    return stack;
  }

  function logoNode() {
    if (!logoData || !logoData.dataUrl) return { text: "" };
    return { image: logoData.dataUrl, fit: [170, 80], alignment: "right" };
  }

  var COMMON_TEXTS = ["subject", "servicePeriod", "paymentMethod", "legalTerms", "mentions"];
  var QUOTE_TEXTS = COMMON_TEXTS.concat(["exclusions", "paymentDelay"]);

  // Tout ce qui figure sur le document. C'est aussi ce qui est archivé dans
  // l'historique pour pouvoir re-télécharger le PDF plus tard.
  function collectSnapshot() {
    var emission = parseDate($("dateEmission").value) || new Date();
    var echeance = parseDate($("dateEcheance").value) || addMonths(emission, 1);
    var snap = {
      issueDate: toIsoDate(emission),
      dueDate: toIsoDate(echeance),
      currency: $("devise").value,
      noTva: $("tvaNonApplicable").checked,
      issuer: issuer.readForm(),
      client: client.readForm(),
      lines: getLines().map(function (l) {
        return {
          description: l.description,
          qty: l.qty,
          unit: l.unit,
          pu: l.pu,
          discount: l.discount,
          tva: l.tva,
          option: l.option,
        };
      }),
    };
    (mode === "quote" ? QUOTE_TEXTS : COMMON_TEXTS).forEach(function (f) {
        snap[f] = $(f).value.trim();
      });
    if (mode === "quote") {
      snap.milestones = getMilestones();
      snap.accent = accent;
    } else if (linked) {
      // Le serveur réécrit ces deux champs à partir du devis réel.
      snap.quote = { number: quoteNumber(linked), issueDate: linked.issue_date };
      var m = linkedMilestone();
      if (m) snap.milestoneType = m.type;
    }
    return snap;
  }

  var INVOICE_TITLES = {
    acompte: "Facture d'acompte",
    intermediaire: "Facture intermédiaire",
    solde: "Facture de solde",
  };

  var GRID_LAYOUT = {
    fillColor: function (rowIndex) {
      return rowIndex === 0 ? "#efefef" : null;
    },
    hLineWidth: function () {
      return 0.5;
    },
    vLineWidth: function () {
      return 0.5;
    },
    hLineColor: function () {
      return "#8a8a8a";
    },
    vLineColor: function () {
      return "#8a8a8a";
    },
    paddingTop: function () {
      return 5;
    },
    paddingBottom: function () {
      return 5;
    },
  };

  // Première ligne de la description, puis les précisions en plus petit.
  function descNode(text, bold) {
    var parts = normSpace(text || "").split("\n");
    var rest = parts.slice(1).join("\n").trim();
    var title = { text: parts[0], bold: !!bold };
    if (!rest) return title;
    return { stack: [title, { text: rest, fontSize: 9, color: "#555", margin: [0, 2, 0, 0] }] };
  }

  function scheduleNodes(snap, money) {
    var ms = snap.milestones || [];
    if (!ms.length) return [];
    var labels = milestoneLabels(ms);
    var sch = computeSchedule(ms, snap.lines, snap.noTva);
    var right = function (t) {
      return { text: t, alignment: "right" };
    };
    var th = function (t, a) {
      return { text: t, style: "th", alignment: a || "left" };
    };
    var body = [
      [th("Étape"), th("Date de facturation"), th("Part", "right")].concat(
        snap.noTva ? [th("Montant", "right")] : [th("Montant HT", "right"), th("Montant TTC", "right")]
      ),
    ];
    sch.items.forEach(function (it, i) {
      var date = fromIsoDate(it.m.date);
      if (it.m.type === "options") {
        var usage = { text: "Selon quantités réelles", alignment: "right", colSpan: snap.noTva ? 2 : 3 };
        body.push([labels[i], date ? fmtDateLong(date) : "—", usage, ""].concat(snap.noTva ? [] : [""]));
        return;
      }
      body.push(
        [labels[i], date ? fmtDateLong(date) : "—", right(fmtPercent(it.percent)), right(money(it.ht))].concat(
          snap.noTva ? [] : [right(money(it.ttc))]
        )
      );
    });
    return [
      {
        unbreakable: true,
        margin: [0, 22, 0, 0],
        stack: [
          { text: "Échéancier de facturation", style: "h2" },
          {
            table: {
              headerRows: 1,
              widths: snap.noTva ? ["*", "auto", 50, 90] : ["*", "auto", 50, 80, 80],
              body: body,
            },
            layout: GRID_LAYOUT,
          },
        ],
      },
    ];
  }

  // Options du devis : un prix à l'unité, sans quantité ni montant.
  function optionNodes(options, noTva, money) {
    if (!options.length) return [];
    var hasDiscount = options.some(function (l) {
      return l.discount > 0;
    });
    var cell = function (t, style) {
      return { text: t, alignment: "right", style: style };
    };
    var head = [{ text: "Description", style: "th" }, cell(noTva ? "Prix unitaire" : "Prix unitaire HT", "th")];
    if (hasDiscount) head.push(cell("Remise", "th"));
    if (!noTva) head.push(cell("TVA", "th"));
    var body = options.map(function (l) {
      // « participant(s) » → « participant » : le prix est donné pour une seule unité.
      var unit = (l.unit || "").replace(/\(s\)/g, "").trim();
      var r = [descNode(l.description), cell(money(l.pu) + (unit ? " / " + unit : ""))];
      if (hasDiscount) r.push(cell(l.discount > 0 ? fmtPercent(l.discount) : ""));
      if (!noTva) r.push(cell(String(l.tva).replace(".", ",") + " %"));
      return r;
    });
    return [
      {
        // Titre et tableau restent ensemble, sauf liste trop longue pour une page.
        unbreakable: options.length <= 15,
        margin: [0, 22, 0, 0],
        stack: [
          { text: "Options et variables", style: "h2", margin: [0, 0, 0, 2] },
          {
            text: "Facturées selon les quantités réelles, non comprises dans le total.",
            fontSize: 9,
            color: "#333",
            margin: [0, 0, 0, 6],
          },
          {
            table: {
              headerRows: 1,
              widths: ["*", 130].concat(hasDiscount ? [44] : [], noTva ? [] : [44]),
              body: [head].concat(body),
            },
            layout: GRID_LAYOUT,
          },
        ],
      },
    ];
  }

  // Conditions affichées en bas de page. Les factures émises avant l'ajout de
  // ces champs n'en ont pas : leur PDF reste identique.
  function termsNodes(snap, isQuote) {
    var bank = !isQuote && isTransfer(snap.paymentMethod);
    var iban = bank ? compactIban(snap.issuer.iban) : "";
    var rows = [
      ["Délai de paiement", snap.paymentDelay],
      ["Mode de paiement", snap.paymentMethod],
      ["IBAN", iban.replace(/(.{4})(?=.)/g, "$1 ")],
      ["BIC", iban && compactIban(snap.issuer.bic)],
      ["Non inclus", snap.exclusions],
      ["", snap.legalTerms],
      ["", snap.mentions],
    ].filter(function (r) {
      return r[1];
    });
    if (!rows.length) return [];
    var length = rows.reduce(function (n, r) {
      return n + r[1].length;
    }, 0);
    return [
      {
        // Gardées d'un seul tenant, sauf texte trop long pour une page.
        unbreakable: isQuote && length < 2500,
        margin: [0, 22, 0, 0],
        stack: (isQuote ? [{ text: "Conditions", style: "h2" }] : []).concat(
          rows.map(function (r) {
            return {
              text: (r[0] ? [{ text: r[0] + " : ", bold: true }] : []).concat([normSpace(r[1])]),
              fontSize: 9,
              color: "#333",
              margin: [0, 0, 0, 3],
            };
          })
        ),
      },
    ];
  }

  function acceptanceNode() {
    var field = function (label) {
      return { text: label, margin: [0, 0, 0, 12] };
    };
    return {
      unbreakable: true,
      margin: [0, 24, 0, 0],
      table: {
        widths: ["*", "*"],
        body: [
          [
            {
              stack: [
                { text: "Acceptation du devis", style: "h2" },
                field("Nom et prénom :"),
                field("Qualité :"),
                field("Date :"),
              ],
            },
            {
              stack: [
                { text: "Mention manuscrite « Bon pour accord », signature et cachet" },
                { text: " ", margin: [0, 0, 0, 60] },
              ],
            },
          ],
        ],
      },
      layout: {
        hLineWidth: function () {
          return 0.5;
        },
        vLineWidth: function (i) {
          return i === 1 ? 0 : 0.5;
        },
        hLineColor: function () {
          return "#8a8a8a";
        },
        vLineColor: function () {
          return "#8a8a8a";
        },
        paddingLeft: function () {
          return 10;
        },
        paddingTop: function () {
          return 8;
        },
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Devis en couleur
  // ---------------------------------------------------------------------------
  var PAGE_W = 511; // largeur utile d'une page A4 avec 42 pt de marges
  var RADIUS = 10;

  function roundRect(w, h, color, r) {
    return { type: "rect", x: 0, y: 0, w: w, h: h, r: r || RADIUS, color: color };
  }

  // Carte aux angles arrondis, de hauteur libre. pdfmake n'arrondit pas les
  // tableaux : le fond est un tableau prolongé en haut et en bas par deux
  // rectangles arrondis de même couleur.
  function roundCard(node, fill, breakable) {
    var cap = function (margin) {
      return { canvas: [roundRect(PAGE_W, 2 * RADIUS, fill)], margin: margin };
    };
    var none = function () {
      return 0;
    };
    var pad = function (n) {
      return function () {
        return n;
      };
    };
    return {
      unbreakable: !breakable,
      stack: [
        cap([0, 0, 0, 0]),
        {
          margin: [0, -RADIUS, 0, 0],
          table: { widths: [PAGE_W - 40], body: [[node]] },
          layout: {
            fillColor: pad(fill),
            hLineWidth: none,
            vLineWidth: none,
            paddingLeft: pad(20),
            paddingRight: pad(20),
            paddingTop: pad(8),
            paddingBottom: pad(RADIUS),
          },
        },
        cap([0, -RADIUS, 0, 0]),
      ],
    };
  }

  // Tableau aéré : petits intitulés, un filet fin entre les lignes.
  // cols : { title, width, right, cell(item) }
  function lightTable(cols, items, lineColor, headColor) {
    var align = function (c, node) {
      return c.right ? Object.assign({ alignment: "right", noWrap: true }, node) : node;
    };
    return {
      table: {
        headerRows: 1,
        dontBreakRows: true,
        widths: cols.map(function (c) {
          return c.width;
        }),
        body: [
          cols.map(function (c) {
            return align(c, { text: c.title, fontSize: 8, color: headColor });
          }),
        ].concat(
          items.map(function (it) {
            return cols.map(function (c) {
              return align(c, c.cell(it));
            });
          })
        ),
      },
      layout: {
        hLineWidth: function (i, node) {
          return i === 0 || i === node.table.body.length ? 0 : 0.75;
        },
        vLineWidth: function () {
          return 0;
        },
        hLineColor: function () {
          return lineColor;
        },
        paddingLeft: function (i) {
          return i === 0 ? 0 : 8;
        },
        paddingRight: function (i, node) {
          return i === node.table.widths.length - 1 ? 0 : 8;
        },
        paddingTop: function (i) {
          return i === 0 ? 0 : 8;
        },
        paddingBottom: function (i, node) {
          return i === 0 ? 5 : i === node.table.body.length - 1 ? 0 : 7;
        },
      },
    };
  }

  function buildColorQuote(snap, number) {
    var theme = makeTheme(snap.accent);
    var GRAY = "#6b6b68";
    var LINE = "#e4e4e1";
    var money = function (n) {
      return fmtMoney(n, snap.currency);
    };
    var date = function (iso) {
      var d = fromIsoDate(iso);
      return d ? fmtDateLong(d) : "—";
    };
    var t = computeTotalsFrom(
      snap.lines.map(function (l) {
        return Object.assign({}, l);
      }),
      snap.noTva
    );
    var lines = t.lines.filter(function (l) {
      return !l.option && (l.description || l.qty || l.pu);
    });
    var options = t.lines.filter(function (l) {
      return l.option && (l.description || l.pu);
    });
    var rate = function (l) {
      return { text: String(l.tva).replace(".", ",") + " %" };
    };
    var discounted = function (list) {
      return list.some(function (l) {
        return l.discount > 0;
      });
    };
    var discountCol = {
      title: "Remise",
      width: 40,
      right: true,
      cell: function (l) {
        return { text: l.discount > 0 ? fmtPercent(l.discount) : "" };
      },
    };
    var tvaCol = { title: "TVA", width: 34, right: true, cell: rate };
    var heading = function (text) {
      return { text: text, fontSize: 13, bold: true, color: theme.ink, margin: [0, 0, 0, 10] };
    };
    var section = function (nodes, breakable) {
      return { unbreakable: !breakable, margin: [0, 26, 0, 0], stack: nodes };
    };

    // Carte principale : objet, montant et dates clés.
    var facts = [
      ["Émis le", date(snap.issueDate)],
      ["Valable jusqu'au", date(snap.dueDate)],
    ];
    if (snap.servicePeriod) facts.push(["Dates de la prestation", snap.servicePeriod]);
    var hero = roundCard(
      {
        color: theme.on,
        stack: [
          {
            columns: [
              { width: "*", text: snap.subject || "Votre devis", fontSize: 21, bold: true, lineHeight: 1.1 },
              {
                width: "auto",
                stack: [
                  { text: t.noTva ? "Total" : "Total TTC", fontSize: 8, color: theme.soft, alignment: "right" },
                  { text: money(t.total), fontSize: 21, bold: true, lineHeight: 1.1, alignment: "right", noWrap: true },
                ],
              },
            ],
            columnGap: 20,
          },
          {
            margin: [0, 18, 0, 0],
            columns: facts.map(function (f, i) {
              return {
                width: i < 2 ? 120 : "*",
                stack: [
                  { text: f[0], fontSize: 8, color: theme.soft },
                  { text: f[1], margin: [0, 1, 0, 0] },
                ],
              };
            }),
          },
        ],
      },
      theme.fill
    );

    var party = function (label, stack) {
      return {
        width: "*",
        stack: [{ text: label, fontSize: 8, color: GRAY, margin: [0, 0, 0, 3] }].concat(stack),
      };
    };
    var issuerStack = partyStackIssuer(snap.issuer).filter(function (n) {
      return n.text !== " ";
    });
    var clientStack = partyStackClient(snap.client, "").slice(1);
    if (clientStack.length) clientStack[0].bold = true;

    var lineCols = [
      {
        title: "Prestation",
        width: "*",
        cell: function (l) {
          return descNode(l.description, true);
        },
      },
      {
        title: "Quantité",
        width: 66,
        right: true,
        cell: function (l) {
          var q = normSpace(new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 3 }).format(l.qty));
          // « jour(s) » s'accorde avec la quantité ; une unité longue peut passer à la ligne.
          var unit = (l.unit || "").replace(/\(s\)/g, Math.abs(l.qty) >= 2 ? "s" : "");
          return { text: q + (unit ? " " + unit : ""), noWrap: unit.length < 12 };
        },
      },
      {
        title: t.noTva ? "Prix unitaire" : "Prix unitaire HT",
        width: 68,
        right: true,
        cell: function (l) {
          return { text: money(l.pu) };
        },
      },
    ].concat(discounted(lines) ? [discountCol] : [], t.noTva ? [] : [tvaCol], [
      {
        title: t.noTva ? "Montant" : "Montant HT",
        width: 72,
        right: true,
        cell: function (l) {
          return { text: money(l._amount), bold: true };
        },
      },
    ]);

    // Sous-totaux, puis total dans une pastille.
    var sums = t.noTva
      ? []
      : [["Sous-total HT", money(t.subtotal)]].concat(
          Object.keys(t.tvaByRate)
            .sort(function (a, b) {
              return b - a;
            })
            .map(function (r) {
              return ["TVA " + r.replace(".", ",") + " %", money(t.tvaByRate[r])];
            })
        );
    var PILL_W = 230;
    var totals = {
      unbreakable: true,
      margin: [PAGE_W - PILL_W, 18, 0, 0],
      stack: sums
        .map(function (s) {
          return {
            columns: [{ text: s[0], color: GRAY }, { text: s[1], alignment: "right" }],
            margin: [16, 0, 16, 4],
          };
        })
        .concat([
          { canvas: [roundRect(PILL_W, 38, theme.fill)], margin: [0, 4, 0, 0] },
          {
            columns: [
              { text: t.noTva ? "Total" : "Total TTC", bold: true },
              { text: money(t.total), bold: true, alignment: "right" },
            ],
            color: theme.on,
            fontSize: 12,
            margin: [16, -27, 16, 12],
          },
        ])
        .concat(
          t.noTva
            ? [{ text: "TVA non applicable, art. 293 B du CGI", fontSize: 8, color: GRAY, alignment: "right", margin: [0, 4, 0, 0] }]
            : []
        ),
    };

    var content = [
      {
        columns: [
          {
            width: "*",
            stack: [
              { text: "Devis", fontSize: 26, bold: true, lineHeight: 1.1 },
              { text: number, color: GRAY, margin: [0, 2, 0, 0] },
            ],
          },
          Object.assign({ width: 170 }, logoNode(), { fit: [150, 60] }),
        ],
        margin: [0, 0, 0, 18],
      },
      hero,
      {
        columns: [party("De", issuerStack), party("Pour", clientStack)],
        columnGap: 24,
        margin: [0, 20, 0, 0],
      },
      { margin: [0, 24, 0, 0], stack: [lightTable(lineCols, lines, LINE, GRAY)] },
      totals,
    ];

    if (options.length) {
      var optionCols = [
        {
          title: "Description",
          width: "*",
          cell: function (l) {
            return descNode(l.description, true);
          },
        },
      ].concat(discounted(options) ? [discountCol] : [], t.noTva ? [] : [tvaCol], [
        {
          title: t.noTva ? "Prix unitaire" : "Prix unitaire HT",
          width: 130,
          right: true,
          cell: function (l) {
            // « participant(s) » → « participant » : le prix vaut pour une seule unité.
            var unit = (l.unit || "").replace(/\(s\)/g, "").trim();
            return { text: [{ text: money(l.pu), bold: true }, unit ? " / " + unit : ""] };
          },
        },
      ]);
      var long = options.length > 12;
      content.push({
        margin: [0, 20, 0, 0],
        stack: [
          roundCard(
            {
              stack: [
                Object.assign(heading("Options et variables"), { margin: [0, 0, 0, 1] }),
                {
                  text: "Facturées selon les quantités réelles, non comprises dans le total.",
                  fontSize: 9,
                  color: "#555",
                  margin: [0, 0, 0, 12],
                },
                lightTable(optionCols, options, theme.rule, "#555"),
              ],
            },
            theme.tint,
            long
          ),
        ],
      });
    }

    var ms = snap.milestones;
    if (ms.length) {
      var labels = milestoneLabels(ms);
      var steps = computeSchedule(ms, snap.lines, snap.noTva).items.map(function (it, i) {
        return Object.assign({ label: labels[i], usage: it.m.type === "options" }, it);
      });
      content.push(
        section([
          heading("Échéancier de facturation"),
          lightTable(
            [
              {
                title: "Étape",
                width: "*",
                cell: function (s) {
                  return { text: s.label, bold: true };
                },
              },
              {
                title: "Date de facturation",
                width: 100,
                cell: function (s) {
                  return { text: date(s.m.date) };
                },
              },
              {
                title: "Part",
                width: 44,
                right: true,
                cell: function (s) {
                  return { text: s.usage ? "" : fmtPercent(s.percent) };
                },
              },
            ].concat(
              snap.noTva
                ? []
                : [
                    {
                      title: "Montant HT",
                      width: 72,
                      right: true,
                      cell: function (s) {
                        return { text: s.usage ? "" : money(s.ht) };
                      },
                    },
                  ],
              [
                {
                  title: snap.noTva ? "Montant" : "Montant TTC",
                  width: 92,
                  right: true,
                  cell: function (s) {
                    return s.usage ? { text: "Selon quantités", color: "#555" } : { text: money(s.ttc), bold: true };
                  },
                },
              ]
            ),
            steps,
            LINE,
            GRAY
          ),
        ])
      );
    }

    var terms = [
      ["Délai de paiement", snap.paymentDelay],
      ["Mode de paiement", snap.paymentMethod],
      ["Non inclus", snap.exclusions],
      ["Retard et escompte", snap.legalTerms],
      ["Autres mentions", snap.mentions],
    ].filter(function (r) {
      return r[1];
    });
    if (terms.length) {
      var length = terms.reduce(function (n, r) {
        return n + r[1].length;
      }, 0);
      content.push(
        section(
          [heading("Conditions")].concat(
            terms.map(function (r) {
              return {
                columns: [
                  { width: 110, text: r[0], color: GRAY },
                  { width: "*", text: normSpace(r[1]) },
                ],
                fontSize: 9,
                margin: [0, 0, 0, 5],
              };
            })
          ),
          length > 2500
        )
      );
    }

    var field = function (label, last) {
      return { text: label, fontSize: 9, color: "#555", margin: [0, 0, 0, last ? 0 : 16] };
    };
    content.push({
      margin: [0, 26, 0, 0],
      stack: [
        roundCard(
          {
            columns: [
              {
                width: "*",
                stack: [heading("Bon pour accord"), field("Nom et prénom"), field("Qualité"), field("Date", true)],
              },
              {
                width: 240,
                stack: [
                  { canvas: [roundRect(240, 104, "#ffffff", 8)] },
                  {
                    text: "Mention « Bon pour accord », signature et cachet",
                    fontSize: 8,
                    color: GRAY,
                    relativePosition: { x: 12, y: -94 },
                  },
                ],
              },
            ],
          },
          theme.tint
        ),
      ],
    });

    return {
      pageSize: "A4",
      pageMargins: [42, 40, 42, 54],
      defaultStyle: { fontSize: 10, color: "#1c1c1a", lineHeight: 1.25 },
      content: content,
      footer: pageFooter(number),
    };
  }

  function pageFooter(number) {
    return function (page, pages) {
      return {
        text: number + " · Page " + page + "/" + pages,
        alignment: "center",
        fontSize: 8,
        color: "#555",
        margin: [42, 20, 42, 0],
      };
    };
  }

  // Un devis archivé se reconnaît à son échéancier (éventuellement vide).
  function buildDocDefinition(snap, number) {
    var isQuote = Array.isArray(snap.milestones);
    // Les devis émis avant l'ajout des couleurs gardent leur présentation.
    if (isQuote && snap.accent) return buildColorQuote(snap, number);
    var t = computeTotalsFrom(
      snap.lines.map(function (l) {
        return Object.assign({}, l);
      }),
      snap.noTva
    );
    var cur = snap.currency;
    var money = function (n) {
      return fmtMoney(n, cur);
    };
    var emission = fromIsoDate(snap.issueDate);
    var echeance = fromIsoDate(snap.dueDate);
    var tvaApplicable = !t.noTva;

    // Tableau des lignes (colonne Remise seulement si une remise est accordée)
    var hasDiscount = t.lines.some(function (l) {
      return l.discount > 0;
    });
    var hasUnit = t.lines.some(function (l) {
      return l.unit;
    });
    var head = [
      { text: "Description", style: "th" },
      { text: "Qté", style: "th", alignment: "right" },
      { text: "Prix unitaire", style: "th", alignment: "right" },
    ];
    if (hasDiscount) head.push({ text: "Remise", style: "th", alignment: "right" });
    if (tvaApplicable) head.push({ text: "TVA", style: "th", alignment: "right" });
    head.push({ text: "Montant", style: "th", alignment: "right" });

    var body = [head];
    var pdfLines = t.lines.filter(function (l) {
      // Au devis, les options ont leur propre tableau ; sur une facture, celles
      // sans quantité n'ont pas été consommées.
      if (l.option && (isQuote || !l.qty)) return false;
      return l.description || l._amount !== 0 || l.qty !== 0 || l.pu !== 0;
    });
    pdfLines.forEach(function (l) {
      var qtyStr = normSpace(
        new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 3 }).format(l.qty)
      );
      var r = [
        descNode(l.description),
        { text: qtyStr + (l.unit ? " " + l.unit : ""), alignment: "right" },
        { text: money(l.pu), alignment: "right" },
      ];
      if (hasDiscount) r.push({ text: l.discount > 0 ? fmtPercent(l.discount) : "", alignment: "right" });
      if (tvaApplicable)
        r.push({ text: String(l.tva).replace(".", ",") + " %", alignment: "right" });
      r.push({ text: money(l._amount), alignment: "right" });
      body.push(r);
    });

    var widths = tvaApplicable ? ["*", 34, 74, 44, 74] : ["*", 40, 90, 90];
    if (hasUnit) widths[1] = 58;
    // « participant(s) » ne tient pas dans la largeur normale.
    if (t.lines.some(function (l) { return (l.unit || "").length > 11; })) widths[1] = 72;
    if (hasDiscount) widths.splice(3, 0, 44);

    var info = [
      [isQuote ? "Numéro de devis" : "Numéro de facture", number],
      ["Date d'émission", fmtDateLong(emission)],
      [isQuote ? "Valable jusqu'au" : "Date d'échéance", fmtDateLong(echeance)],
    ];
    if (snap.quote) {
      info.push(["Devis de référence", snap.quote.number + " du " + fmtDateLong(fromIsoDate(snap.quote.issueDate))]);
    }
    if (snap.servicePeriod) info.push(["Dates de la prestation", snap.servicePeriod]);
    // Un seul des deux : le titre du devis, ou la somme due de la facture.
    var headline = isQuote ? snap.subject || "" : money(t.total) + " dus le " + fmtDateLong(echeance);
    if (!isQuote && snap.subject) info.push(["Objet", snap.subject]);

    // Totaux
    var totalsBody = [];
    if (t.noTva) {
      totalsBody.push(["Sous-total", money(t.subtotal)]);
      totalsBody.push(["Total", money(t.total)]);
    } else {
      totalsBody.push(["Sous-total HT", money(t.subtotal)]);
      Object.keys(t.tvaByRate)
        .sort(function (a, b) {
          return b - a;
        })
        .forEach(function (rate) {
          totalsBody.push(["TVA " + String(rate).replace(".", ",") + " %", money(t.tvaByRate[rate])]);
        });
      totalsBody.push(["Total TTC", money(t.total)]);
    }

    var content = [
      {
        columns: [
          { text: isQuote ? "Devis" : INVOICE_TITLES[snap.milestoneType] || "Facture", fontSize: 30, bold: true },
          logoNode(),
        ],
      },
      { text: " ", margin: [0, 18, 0, 0] },
      {
        table: {
          body: info.map(function (r) {
            return [{ text: r[0], bold: true }, r[1]];
          }),
        },
        layout: "noBorders",
        margin: [0, 0, 0, 20],
      },
      {
        columns: [
          { width: "*", stack: partyStackIssuer(snap.issuer) },
          { width: "*", stack: partyStackClient(snap.client, isQuote ? "Client" : "Facturer à") },
        ],
        columnGap: 24,
      },
      {
        text: headline,
        fontSize: 15,
        bold: true,
        margin: [0, 26, 0, 12],
      },
      {
        table: { headerRows: 1, widths: widths, body: body },
        layout: GRID_LAYOUT,
      },
      {
        columns: [
          { width: "*", text: "" },
          {
            width: "auto",
            table: {
              body: totalsBody.map(function (r, i) {
                return [
                  { text: r[0], alignment: "right", bold: i === totalsBody.length - 1 },
                  { text: r[1], alignment: "right", bold: i === totalsBody.length - 1 },
                ];
              }),
            },
            layout: "noBorders",
            margin: [0, 14, 0, 0],
          },
        ],
      },
    ];

    if (!isQuote) {
      content.push({
      columns: [
        { width: "*", text: "" },
        {
          width: "auto",
          table: { body: [[{ text: "Montant dû", bold: true }, { text: money(t.total), bold: true }]] },
          layout: {
            hLineWidth: function (i) {
              return i === 0 ? 1 : 0;
            },
            vLineWidth: function () {
              return 0;
            },
            hLineColor: function () {
              return "#1c1c1a";
            },
            paddingTop: function () {
              return 6;
            },
          },
          margin: [0, 2, 0, 0],
        },
      ],
    });
    }

    if (t.noTva) {
      content.push({
        text: "TVA non applicable, art. 293 B du CGI",
        italics: true,
        alignment: "right",
        margin: [0, 26, 0, 0],
        color: "#555",
      });
    }

    if (isQuote) {
      var options = t.lines.filter(function (l) {
        return l.option && (l.description || l.pu);
      });
      content = content.concat(optionNodes(options, t.noTva, money), scheduleNodes(snap, money));
    }
    content = content.concat(termsNodes(snap, isQuote));
    if (isQuote) content.push(acceptanceNode());

    var dd = {
      pageSize: "A4",
      pageMargins: [42, 44, 42, 54],
      defaultStyle: { fontSize: 10, color: "#1c1c1a", lineHeight: 1.25 },
      styles: { th: { bold: true, fontSize: 10 }, h2: { bold: true, fontSize: 12, margin: [0, 0, 0, 6] } },
      content: content,
    };
    // Les factures émises avant l'ajout de la pagination (reconnaissables à
    // l'absence de conditions) gardent un PDF identique à l'original.
    if (snap.legalTerms !== undefined) {
      dd.footer = pageFooter(number);
    }
    return dd;
  }

  // ---------------------------------------------------------------------------
  // Prévisualiser / Générer
  // ---------------------------------------------------------------------------
  function ensureReady() {
    if (typeof pdfMake === "undefined") {
      toast("La librairie PDF n'est pas chargée : ouvrez la page via un serveur local (voir README).", "error");
      return false;
    }
    return true;
  }

  var previewUrl = null;
  function revokePreview() {
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      previewUrl = null;
    }
  }

  $("btnPreview").addEventListener("click", function () {
    if (!ensureReady()) return;
    var dd = buildDocDefinition(collectSnapshot(), currentInvoiceNumber());
    Promise.resolve(pdfMake.createPdf(dd).getBlob())
      .then(function (blob) {
        revokePreview();
        previewUrl = URL.createObjectURL(blob);
        $("previewFrame").src = previewUrl;
        $("previewModal").classList.remove("hidden");
      })
      .catch(function (e) {
        toast("Erreur lors de la génération de l'aperçu : " + (e && e.message), "error");
      });
  });
  $("previewClose").addEventListener("click", function () {
    $("previewModal").classList.add("hidden");
    $("previewFrame").removeAttribute("src");
    revokePreview();
  });
  $("previewModal").addEventListener("click", function (e) {
    if (e.target === $("previewModal")) $("previewClose").click();
  });

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();

    // Lien de secours : certains navigateurs bloquent les téléchargements
    // successifs déclenchés par script tant que l'utilisateur n'a pas
    // autorisé « télécharger plusieurs fichiers » pour le site. Ce lien
    // ouvre le PDF dans un onglet (toujours autorisé) d'où il peut être
    // enregistré ou imprimé.
    var fb = $("fallbackLink");
    if (!fb) {
      fb = document.createElement("a");
      fb.id = "fallbackLink";
      fb.className = "fallback-link";
      fb.target = "_blank";
      fb.rel = "noopener";
      document.querySelector(".actions").insertAdjacentElement("beforebegin", fb);
    }
    if (fb.dataset.url) URL.revokeObjectURL(fb.dataset.url);
    fb.dataset.url = url;
    fb.href = url;
    fb.textContent = "Le téléchargement n'a pas démarré ? Ouvrir " + filename;
    fb.style.display = "block";
  }

  function pdfBlob(snap, number) {
    return Promise.resolve(pdfMake.createPdf(buildDocDefinition(snap, number)).getBlob());
  }

  // Le numéro est attribué et la facture archivée par le serveur AVANT de
  // produire le PDF : si le PDF échoue, la facture reste récupérable depuis
  // l'historique et aucun numéro n'est perdu.
  var generating = false;
  $("btnGenerate").addEventListener("click", function () {
    if (!ensureReady() || generating) return;
    if (!parseDate($("dateEmission").value) || !parseDate($("dateEcheance").value)) {
      toast("Dates invalides : utilisez le format jj/mm/aaaa.", "error");
      return;
    }
    var isQuote = mode === "quote";
    if (isQuote) {
      var schedError = currentSchedule().error;
      if (schedError) {
        toast("Échéancier : " + schedError, "error");
        return;
      }
    }
    // Un numéro de facture est définitif : pas de facture d'options à 0 €.
    var totals = computeTotals();
    var hasOptions = totals.lines.some(function (l) {
      return l.option;
    });
    if (!isQuote && hasOptions && !totals.total) {
      toast("Saisissez les quantités réelles des options avant de générer la facture.", "error");
      return;
    }
    if (!isQuote && isTransfer($("paymentMethod").value)) {
      var iban = $("i_iban").value.trim();
      if (iban && !validIban(iban)) {
        toast("IBAN invalide : vérifiez la saisie avant de générer la facture.", "error");
        return;
      }
      if (!iban && !confirm("Paiement par virement, mais aucun IBAN n'est renseigné dans « Votre entreprise ».\n\nGénérer la facture sans IBAN ?")) return;
    }
    var name = isQuote ? "Devis" : "Facture";
    var body = { snapshot: collectSnapshot() };
    if (!isQuote && linked) {
      body.quoteSeq = linked.seq;
      body.milestoneId = $("linkMilestone").value || null;
      body.quoteVersion = linked.version;
    }
    var edited = isQuote ? editing : null;
    if (edited) body.version = edited.version;
    generating = true;
    $("btnGenerate").disabled = true;
    (edited ? api("PUT", "quotes/" + edited.seq, body) : postDocument(isQuote ? "quotes" : "invoices", body))
      .then(function (res) {
        if (!res) return; // dépassement du devis non confirmé
        archivedLines = linesKey(body.snapshot.lines);
        if (isQuote) res.number = quoteNumber(res);
        if (edited) stopEditing();
        else if (isQuote) S.nextQuoteSeq = res.nextSeq;
        else S.nextSeq = res.nextSeq;
        renderInvoiceNumber();
        if (!isQuote) selectQuote(null);
        refreshState().catch(function () {});
        if (!$("historyPanel").classList.contains("hidden")) loadHistory();
        return pdfBlob(res.snapshot, res.number).then(
          function (blob) {
            downloadBlob(blob, fileName(name, res.number));
            toast(name + " " + res.number + (edited ? " enregistré." : isQuote ? " généré." : " générée."));
          },
          function (e) {
            toast(
              name + " " + res.number + " : document enregistré mais PDF en erreur (" + errMsg(e) + "). Re-téléchargez-le depuis l'historique.",
              "error"
            );
          }
        );
      })
      .catch(function (e) {
        toast("Génération impossible : " + errMsg(e), "error");
      })
      .then(function () {
        generating = false;
        $("btnGenerate").disabled = false;
      });
  });

  // Une facture peut dépasser le devis (travaux supplémentaires), mais
  // seulement après confirmation.
  function postDocument(path, body) {
    return api("POST", path, body).catch(function (e) {
      if (e.code !== "over") throw e;
      if (!confirm(errMsg(e) + "\n\nÉmettre la facture quand même ?")) return null;
      return api("POST", path, Object.assign({ force: true }, body));
    });
  }

  // ---------------------------------------------------------------------------
  // Lien facture -> devis
  // ---------------------------------------------------------------------------
  var linked = null; // devis complet (avec ses factures) relié à la facture en cours

  function option(value, text, disabled) {
    var o = document.createElement("option");
    o.value = value;
    o.textContent = text;
    o.disabled = !!disabled;
    return o;
  }
  function quoteLabel(q) {
    return [quoteNumber(q), q.client_name, q.subject].filter(Boolean).join(" — ");
  }
  function fillQuoteSelect(sel, value) {
    sel.replaceChildren(option("", "— Aucun devis —"));
    S.quotes.forEach(function (q) {
      sel.appendChild(option(q.seq, quoteLabel(q)));
    });
    sel.value = value || "";
  }
  function invoiceOf(quote, milestoneId) {
    return quote.invoices.filter(function (i) {
      return i.milestone_id === milestoneId;
    })[0];
  }
  // Les échéances déjà facturées restent visibles mais non sélectionnables.
  function fillMilestoneSelect(sel, quote, value, exceptSeq) {
    var ms = quote ? quote.snapshot.milestones : [];
    var labels = milestoneLabels(ms);
    sel.replaceChildren(option("", ms.length ? "— Aucune échéance précise —" : "—"));
    ms.forEach(function (m, i) {
      var inv = invoiceOf(quote, m.id);
      var taken = inv && inv.seq !== exceptSeq;
      sel.appendChild(option(m.id, labels[i] + (taken ? " (facturée : " + inv.number + ")" : ""), taken));
    });
    sel.value = value || "";
    sel.disabled = !ms.length;
  }

  function showLinked(quote, milestoneId) {
    linked = quote;
    fillQuoteSelect($("linkQuote"), quote && quote.seq);
    fillMilestoneSelect($("linkMilestone"), quote, milestoneId);
    $("linkFill").disabled = !quote;
  }
  var linkRequest = 0;
  function selectQuote(seq, milestoneId) {
    var req = ++linkRequest;
    if (!seq) {
      showLinked(null);
      return Promise.resolve();
    }
    // Bloque « Générer » le temps du chargement : la facture partirait sans lien.
    $("btnGenerate").disabled = true;
    return api("GET", "quotes/" + seq)
      .then(function (q) {
        if (req === linkRequest) showLinked(q, milestoneId);
      })
      .catch(function (e) {
        if (req === linkRequest) showLinked(null);
        throw e;
      })
      .finally(function () {
        if (req === linkRequest) $("btnGenerate").disabled = generating;
      });
  }
  function linkedMilestone() {
    if (!linked) return null;
    return (
      linked.snapshot.milestones.filter(function (m) {
        return m.id === $("linkMilestone").value;
      })[0] || null
    );
  }

  $("linkQuote").addEventListener("change", function () {
    selectQuote($("linkQuote").value).catch(function (e) {
      toast("Devis indisponible : " + errMsg(e), "error");
    });
  });
  $("linkFill").addEventListener("click", function () {
    if (confirmReplace()) fillFromQuote(false);
  });

  // Lignes du dernier document émis : déjà archivées, on peut les remplacer
  // sans demander confirmation.
  var archivedLines = null;

  // La quantité d'une option dépend du mode affiché : elle ne compte pas ici.
  function linesKey(lines) {
    return JSON.stringify(
      lines.map(function (l) {
        return l.option ? Object.assign({}, l, { qty: 0 }) : l;
      })
    );
  }

  function confirmReplace() {
    var lines = collectSnapshot().lines;
    var filled = lines.some(function (l) {
      return l.description || l.pu;
    });
    return !filled || linesKey(lines) === archivedLines || confirm("Remplacer les lignes de la facture en cours ?" + (editing ? " La modification du devis sera abandonnée." : ""));
  }

  // Lignes de facture pour une échéance du devis relié :
  // - acompte / intermédiaire : une ligne par taux de TVA, au prorata ;
  // - solde ou devis entier : tout le devis, moins ce qui est déjà facturé ;
  // - options : les lignes en option, dont il reste à saisir les quantités.
  function linesFromQuote(quote, m) {
    var snap = quote.snapshot;
    if (m && m.type === "options") {
      return snap.lines
        .filter(function (l) {
          return l.option;
        })
        .map(function (l) {
          return Object.assign({}, l, { qty: null });
        });
    }
    if (m && m.type !== "solde") {
      var idx = snap.milestones.indexOf(m);
      var item = computeSchedule(snap.milestones, snap.lines, snap.noTva).items[idx];
      var label =
        milestoneLabels(snap.milestones)[idx] +
        " (" + fmtPercent(item.percent) + ") sur devis " + quoteNumber(quote) +
        (snap.subject ? " — " + snap.subject : "");
      return Object.keys(item.shares)
        .filter(function (k) {
          return item.shares[k] !== 0;
        })
        .map(function (k) {
          return { description: label, qty: 1, pu: item.shares[k], tva: k };
        });
    }
    var lines = snap.lines.filter(function (l) {
      return !l.option && (l.description || l.qty * l.pu);
    });
    quote.invoices.forEach(function (inv) {
      var byRate = htByRate(inv.snapshot.lines, inv.snapshot.noTva);
      Object.keys(byRate).forEach(function (k) {
        if (!byRate[k]) return;
        lines.push({
          description: "Déjà facturé : " + inv.number + " du " + fmtDateLong(fromIsoDate(inv.issue_date)),
          qty: 1,
          pu: -byRate[k],
          tva: k,
        });
      });
    });
    return lines;
  }

  function fillFromQuote(optionsOnly) {
    setEditing(null); // le formulaire ne contient plus le devis en cours de modification
    var snap = linked.snapshot;
    var m = optionsOnly ? { type: "options" } : linkedMilestone();
    issuer.load(snap.issuer);
    client.load(snap.client);
    $("devise").value = snap.currency;
    $("tvaNonApplicable").checked = snap.noTva;
    applyTvaVisibility();
    COMMON_TEXTS.forEach(function (f) {
      $(f).value = snap[f] || "";
    });
    // Une facture se date du jour où on l'émet, pas de la date prévue au devis.
    var today = new Date();
    $("dateEmission").value = fmtDateInput(today);
    $("dateEcheance").value = fmtDateInput(addMonths(today, 1));
    $("linesBody").replaceChildren();
    linesFromQuote(linked, m).forEach(function (l) {
      addLine(l);
    });
    renderInvoiceNumber();
    recompute();
    if (m && m.type === "options") toast("Saisissez les quantités réelles de chaque option.");
    if (m && m.type === "solde") {
      var pending = snap.milestones.filter(function (x) {
        return x !== m && x.type !== "options" && !invoiceOf(linked, x.id);
      }).length;
      if (pending) {
        toast("Attention : " + pending + " étape(s) non facturée(s) sont incluses dans ce solde.", "error");
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Modification d'un devis
  // ---------------------------------------------------------------------------
  var editing = null; // { seq, number, version, prefs } du devis ouvert

  function setEditing(q) {
    editing = q;
    $("editBanner").classList.toggle("hidden", !q);
    if (q) {
      $("editText").textContent =
        "Vous modifiez le devis " + quoteNumber(q) + ". La version actuelle restera consultable dans l'historique.";
    }
    renderInvoiceNumber();
  }

  function editQuote(seq) {
    var filled = collectSnapshot().lines.some(function (l) {
      return l.description || l.pu;
    });
    if (filled && linesKey(collectSnapshot().lines) !== archivedLines && !confirm("Remplacer la saisie en cours par ce devis ?")) return;
    api("GET", "quotes/" + seq)
      .then(function (q) {
        var snap = q.snapshot;
        if (q.invoices.length) throw new Error("une facture est reliée à ce devis");
        // Réglages habituels, à rétablir une fois la modification terminée.
        var prefs = editing ? editing.prefs : loadPrefs();
        setEditing({ seq: q.seq, number: q.number, version: q.version, prefs: prefs });
        setMode("quote");
        issuer.load(snap.issuer);
        client.load(snap.client);
        $("devise").value = snap.currency;
        $("tvaNonApplicable").checked = snap.noTva;
        applyTvaVisibility();
        QUOTE_TEXTS.forEach(function (f) {
          $(f).value = snap[f] || "";
        });
        setAccent(snap.accent);
        $("dateEmission").value = fmtDateInput(fromIsoDate(snap.issueDate));
        $("dateEcheance").value = fmtDateInput(fromIsoDate(snap.dueDate));
        $("linesBody").replaceChildren();
        $("msBody").replaceChildren();
        snap.lines.forEach(function (l) {
          addLine(Object.assign({}, l, l.option ? { qty: null } : {}));
        });
        snap.milestones.forEach(function (m) {
          addMilestone(m.type, m);
        });
        archivedLines = linesKey(collectSnapshot().lines);
        recompute();
        $("invoiceForm").scrollIntoView({ behavior: "smooth" });
      })
      .catch(function (e) {
        toast("Modification impossible : " + errMsg(e), "error");
      });
  }

  // Formulaire vierge avec les réglages habituels : évite de générer par
  // mégarde un second devis identique.
  function stopEditing() {
    var prefs = editing.prefs;
    setEditing(null);
    applyPrefs(prefs);
    ["subject", "servicePeriod", "exclusions"].forEach(function (f) {
      $(f).value = "";
    });
    resetDates();
    $("msBody").replaceChildren();
    $("linesBody").replaceChildren();
    addLine();
    archivedLines = null;
    renderInvoiceNumber();
    persistSettings();
  }
  $("editCancel").addEventListener("click", function () {
    if (generating || !confirm("Abandonner la modification ? Le devis reste inchangé.")) return;
    stopEditing();
  });

  // Depuis l'historique des devis : ouvre une facture pré-remplie et reliée.
  function invoiceFromQuote(seq, milestoneId, optionsOnly) {
    if (!confirmReplace()) return;
    selectQuote(seq, milestoneId)
      .then(function () {
        setMode("invoice");
        persistSettings();
        fillFromQuote(optionsOnly);
        $("invoiceForm").scrollIntoView({ behavior: "smooth" });
      })
      .catch(function (e) {
        toast("Devis indisponible : " + errMsg(e), "error");
      });
  }
  // ---------------------------------------------------------------------------
  // Historique des documents
  // ---------------------------------------------------------------------------
  var shortDateFmt = new Intl.DateTimeFormat("fr-FR");

  function el(tag, props, children) {
    var n = Object.assign(document.createElement(tag), props || {});
    (children || []).forEach(function (c) {
      n.append(c);
    });
    return n;
  }
  function smallButton(text, onClick, title) {
    var b = el("button", { type: "button", className: "btn btn-sm", textContent: text, title: title || "" });
    b.addEventListener("click", onClick);
    return b;
  }

  var openQuoteSeq = null; // devis dont le détail est déplié
  var historyRequest = 0;

  function loadHistory() {
    var req = ++historyRequest;
    var isQuote = mode === "quote";
    $("historyTitle").textContent = isQuote ? "Devis émis" : "Factures émises";
    $("historyEmpty").textContent = isQuote ? "Aucun devis émis pour l'instant." : "Aucune facture émise pour l'instant.";
    var heads = isQuote
      ? ["Numéro", "Émis le", "Client", "Total", "Facturé", "Par", ""]
      : ["Numéro", "Émise le", "Client", "Total", "Devis", "Par", ""];
    $("historyHead").replaceChildren.apply(
      $("historyHead"),
      heads.map(function (h) {
        return el("th", { textContent: h, className: h === "Total" ? "num" : "" });
      })
    );
    return Promise.all([api("GET", "state"), api("GET", "invoices")])
      .then(function (r) {
        if (req !== historyRequest) return;
        S.quotes = r[0].quotes;
        var docs = isQuote ? S.quotes : r[1].invoices;
        $("historyEmpty").classList.toggle("hidden", docs.length > 0);
        $("historyBody").replaceChildren();
        docs.forEach(function (d) {
          var tr = isQuote ? quoteRow(d, r[1].invoices) : invoiceRow(d);
          $("historyBody").appendChild(tr);
          if (isQuote && d.seq === openQuoteSeq) toggleQuoteDetail(tr, d, r[1].invoices);
        });
      })
      .catch(function (e) {
        toast("Historique indisponible : " + errMsg(e), "error");
      });
  }

  function docRow(d, linkCell, buttons) {
    return el("tr", {}, [
      el("td", { textContent: quoteNumber(d) }),
      el("td", { textContent: shortDateFmt.format(fromIsoDate(d.issue_date)) }),
      el("td", { textContent: [d.client_name || "—", d.subject].filter(Boolean).join(" — ") }),
      el("td", { textContent: fmtMoney(d.total, d.currency), className: "num" }),
      el("td", {}, [linkCell]),
      el("td", { textContent: (d.created_by || "").split("@")[0] }),
      el("td", {}, buttons),
    ]);
  }

  // Déplie / replie une ligne de détail sous `tr`. Renvoie la cellule à remplir.
  function toggleDetail(tr) {
    var next = tr.nextElementSibling;
    if (next && next.classList.contains("detail")) {
      next.remove();
      return null;
    }
    var td = el("td", { colSpan: 7, textContent: "Chargement…" });
    tr.after(el("tr", { className: "detail" }, [td]));
    return td;
  }

  function saveLink(invoiceSeq, quoteSeq, milestoneId) {
    return api("PUT", "invoices/" + invoiceSeq + "/quote", { quoteSeq: quoteSeq, milestoneId: milestoneId || null })
      .then(function () {
        toast(quoteSeq ? "Facture reliée au devis." : "Facture détachée du devis.");
        // Le devis relié à la facture en cours a pu changer d'état.
        if (linked) selectQuote(linked.seq, $("linkMilestone").value).catch(function () {});
        return loadHistory();
      })
      .catch(function (e) {
        toast("Lien impossible : " + errMsg(e), "error");
      });
  }

  function invoiceRow(inv) {
    var link = "—";
    if (inv.quote_seq) {
      link = el("button", { type: "button", className: "linklike", textContent: inv.quote_number, title: "Voir le devis" });
      link.addEventListener("click", function () {
        openQuoteSeq = inv.quote_seq;
        setMode("quote");
      });
    }
    var tr = docRow(inv, link, [
      smallButton("PDF", function () {
        redownload("invoices", inv.seq);
      }, "Re-télécharger " + inv.number),
      " ",
      smallButton(inv.quote_seq ? "Modifier le lien" : "Relier", function () {
        var td = toggleDetail(tr);
        if (td) invoiceLinkForm(td, inv);
      }),
    ]);
    return tr;
  }

  function invoiceLinkForm(td, inv) {
    var qSel = el("select", { ariaLabel: "Devis" });
    var mSel = el("select", { ariaLabel: "Échéance du devis" });
    var save = smallButton("Enregistrer le lien", function () {
      saveLink(inv.seq, Number(qSel.value) || null, mSel.value);
    });
    function loadMilestones(value) {
      fillMilestoneSelect(mSel, null);
      if (!qSel.value) return;
      save.disabled = true;
      var seq = qSel.value;
      api("GET", "quotes/" + seq)
        .then(function (q) {
          if (qSel.value !== seq) return;
          fillMilestoneSelect(mSel, q, value, inv.seq);
          save.disabled = false;
        })
        .catch(function (e) {
          toast("Devis indisponible : " + errMsg(e), "error");
        });
    }
    fillQuoteSelect(qSel, inv.quote_seq);
    qSel.addEventListener("change", function () {
      save.disabled = false;
      loadMilestones();
    });
    loadMilestones(inv.milestone_id);
    td.replaceChildren(el("div", { className: "link-form" }, [qSel, mSel, save]));
  }

  function quoteRow(q, invoices) {
    var state = q.invoice_count
      ? fmtPercent(q.subtotal ? (q.invoiced / q.subtotal) * 100 : 0) +
        " (" + q.invoice_count + (q.invoice_count > 1 ? " factures)" : " facture)")
      : "—";
    var edit = smallButton("Modifier", function () {
      editQuote(q.seq);
    }, q.invoice_count ? "Impossible : une facture est reliée à ce devis" : "Modifier ce devis");
    edit.disabled = q.invoice_count > 0;
    var tr = docRow(q, state, [
      smallButton("PDF", function () {
        redownload("quotes", q.seq);
      }, "Re-télécharger " + q.number),
      " ",
      smallButton("Factures", function () {
        toggleQuoteDetail(tr, q, invoices);
      }, "Facturer ce devis ou voir ses factures"),
      " ",
      edit,
    ]);
    return tr;
  }

  function toggleQuoteDetail(tr, q, invoices) {
    var td = toggleDetail(tr);
    openQuoteSeq = td ? q.seq : null;
    if (!td) return;
    api("GET", "quotes/" + q.seq)
      .then(function (quote) {
        renderQuoteDetail(td, quote, invoices);
      })
      .catch(function (e) {
        td.textContent = "Devis indisponible : " + errMsg(e);
      });
  }

  function renderQuoteDetail(td, quote, invoices) {
    var snap = quote.snapshot;
    var ms = snap.milestones;
    var labels = milestoneLabels(ms);
    var nodes = [];
    var invoiced = quote.invoices.reduce(function (t, i) {
      var base = htByRate(i.snapshot.lines, i.snapshot.noTva);
      return Object.keys(base).reduce(function (s, k) {
        return s + base[k];
      }, t);
    }, 0);
    var hasOptions = snap.lines.some(function (l) {
      return l.option;
    });

    nodes.push(el("h3", { textContent: "Échéancier" }));
    if (ms.length) {
      var items = computeSchedule(ms, snap.lines, snap.noTva).items;
      nodes.push(
        el("ul", {}, items.map(function (it, i) {
          var inv = invoiceOf(quote, it.m.id);
          return el("li", {}, [
            el("span", {
              textContent:
                labels[i] + (it.m.type === "options" ? "" : " (" + fmtPercent(it.percent) + ")") + ", à facturer le " +
                shortDateFmt.format(fromIsoDate(it.m.date)),
            }),
            el("span", {
              className: "num",
              textContent:
                it.m.type === "options"
                  ? "Selon quantités réelles"
                  : fmtMoney(it.ttc, quote.currency) + (snap.noTva ? "" : " TTC"),
            }),
            inv
              ? el("span", { textContent: "Facturée : " + inv.number })
              : smallButton("Facturer", function () {
                  invoiceFromQuote(quote.seq, it.m.id);
                }),
          ]);
        }))
      );
    } else {
      nodes.push(
        el("div", { className: "link-form" }, [
          "Facturation en une seule fois.",
        ].concat(
          quote.subtotal - invoiced > 0.01 || !quote.invoices.length
            ? smallButton(quote.invoices.length ? "Facturer le reste" : "Convertir en facture", function () {
                invoiceFromQuote(quote.seq, null);
              })
            : []
        ))
      );
    }

    // Options sans étape prévue à l'échéancier : facturables à tout moment.
    if (hasOptions && !ms.some(function (m) { return m.type === "options"; })) {
      nodes.push(
        el("div", { className: "link-form" }, [
          "Options et variables, selon quantités réelles.",
          smallButton("Facturer les options", function () {
            invoiceFromQuote(quote.seq, null, true);
          }),
        ])
      );
    }

    nodes.push(el("h3", { textContent: "Factures reliées" }));
    nodes.push(
      quote.invoices.length
        ? el("ul", {}, quote.invoices.map(function (inv) {
            var idx = ms.findIndex(function (m) {
              return m.id === inv.milestone_id;
            });
            return el("li", {}, [
              el("span", {
                textContent:
                  inv.number + " du " + shortDateFmt.format(fromIsoDate(inv.issue_date)) +
                  (idx >= 0 ? " — " + labels[idx] : ""),
              }),
              el("span", { className: "num", textContent: fmtMoney(inv.total, inv.currency) }),
              smallButton("PDF", function () {
                redownload("invoices", inv.seq);
              }),
              smallButton("Détacher", function () {
                if (confirm("Détacher la facture " + inv.number + " de ce devis ? La facture est conservée.")) saveLink(inv.seq, null);
              }),
            ]);
          }))
        : el("p", { className: "hint", textContent: "Aucune facture reliée." })
    );

    var free = invoices.filter(function (i) {
      return !i.quote_seq;
    });
    if (free.length) {
      var iSel = el("select", { ariaLabel: "Facture existante" });
      iSel.appendChild(option("", "Relier une facture existante…"));
      free.forEach(function (i) {
        iSel.appendChild(option(i.seq, [i.number, i.client_name, fmtMoney(i.total, i.currency)].filter(Boolean).join(" — ")));
      });
      var mSel = el("select", { ariaLabel: "Échéance du devis" });
      fillMilestoneSelect(mSel, quote);
      nodes.push(
        el("div", { className: "link-form" }, [
          iSel,
          mSel,
          smallButton("Relier", function () {
            if (iSel.value) saveLink(iSel.value, quote.seq, mSel.value);
            else toast("Choisissez une facture à relier.", "error");
          }),
        ])
      );
    }
    if (quote.versions.length) {
      nodes.push(el("h3", { textContent: "Versions précédentes" }));
      nodes.push(
        el("ul", {}, quote.versions.map(function (v) {
          return el("li", {}, [
            el("span", {
              textContent:
                "v" + v.version + " du " + shortDateFmt.format(fromIsoDate(v.issue_date)) +
                ", par " + v.created_by.split("@")[0],
            }),
            el("span", { className: "num", textContent: fmtMoney(v.total, v.currency) }),
            smallButton("PDF", function () {
              redownload("quotes/" + quote.seq + "/versions", v.version);
            }),
          ]);
        }))
      );
    }
    td.replaceChildren.apply(td, nodes);
  }

  function redownload(path, seq) {
    if (!ensureReady()) return;
    api("GET", path + "/" + seq)
      .then(function (doc) {
        var isQuote = path !== "invoices";
        var number = quoteNumber(doc);
        return pdfBlob(doc.snapshot, number).then(function (blob) {
          downloadBlob(blob, fileName(isQuote ? "Devis" : "Facture", number));
        });
      })
      .catch(function (e) {
        toast("Téléchargement impossible : " + errMsg(e), "error");
      });
  }

  $("toggleHistory").addEventListener("click", function () {
    var panel = $("historyPanel");
    panel.classList.toggle("hidden");
    if (!panel.classList.contains("hidden")) loadHistory();
  });

  // ---------------------------------------------------------------------------
  // Paramètres
  // ---------------------------------------------------------------------------
  function showPrefix(p) {
    document.querySelectorAll(".prefix-hint").forEach(function (n) {
      n.textContent = p;
    });
  }
  $("toggleSettings").addEventListener("click", function () {
    $("settingsPanel").classList.toggle("hidden");
  });
  $("saveSettings").addEventListener("click", function () {
    var n = parseInt($("nextSeq").value, 10);
    var nq = parseInt($("nextQuoteSeq").value, 10);
    if (isNaN(n) || n < 1 || isNaN(nq) || nq < 1) {
      toast("Numéro de séquence invalide.", "error");
      return;
    }
    var prefix = normPrefix($("numPrefix").value);
    var jobs = [];
    if (prefix !== S.prefix) {
      jobs.push(
        api("PUT", "settings/prefix", { value: prefix }).then(function (r) {
          S.prefix = r.prefix;
        })
      );
    }
    if (n !== S.nextSeq) {
      jobs.push(
        api("PUT", "counter", { nextSeq: n }).then(function (r) {
          S.nextSeq = r.nextSeq;
        })
      );
    }
    if (nq !== S.nextQuoteSeq) {
      jobs.push(
        api("PUT", "counter/quotes", { nextSeq: nq }).then(function (r) {
          S.nextQuoteSeq = r.nextSeq;
        })
      );
    }
    Promise.all(jobs)
      .then(function () {
        $("numPrefix").value = S.prefix;
        showPrefix(S.prefix);
        renderInvoiceNumber();
        $("settingsPanel").classList.add("hidden");
        if (jobs.length) toast("Paramètres enregistrés pour tout le monde.");
      })
      .catch(function (e) {
        $("nextSeq").value = S.nextSeq;
        $("nextQuoteSeq").value = S.nextQuoteSeq;
        toast(errMsg(e), "error");
      });
  });
  $("numPrefix").addEventListener("input", function () {
    showPrefix(normPrefix($("numPrefix").value));
  });

  // Import des données de l'ancienne version locale (fichier JSON exporté).
  $("importBtn").addEventListener("click", function () {
    $("importInput").click();
  });
  $("importInput").addEventListener("change", function (e) {
    var file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    file
      .text()
      .then(function (txt) {
        var data = JSON.parse(txt);
        return api("POST", "import", {
          issuers: data.issuers || [],
          clients: data.clients || [],
          logo: data.logo && data.logo.dataUrl && !logoData ? data.logo : null,
        });
      })
      .then(function (r) {
        toast(r.imported + " entreprise(s) importée(s).");
        return refreshState();
      })
      .catch(function (err) {
        toast("Import impossible : " + errMsg(err), "error");
      });
  });

  // ---------------------------------------------------------------------------
  // TVA / devise
  // ---------------------------------------------------------------------------
  function applyTvaVisibility() {
    document.querySelector(".lines").classList.toggle("no-tva", $("tvaNonApplicable").checked);
  }
  $("tvaNonApplicable").addEventListener("change", function () {
    applyTvaVisibility();
    persistSettings();
    recompute();
  });
  $("devise").addEventListener("change", function () {
    persistSettings();
    recompute();
    renderInvoiceNumber();
  });

  Object.keys(DEFAULT_TERMS).forEach(function (f) {
    $(f).addEventListener("change", persistSettings);
  });

  $("addLine").addEventListener("click", function () {
    addLine();
  });

  // dates → numéro dépend de l'année d'émission
  ["dateEmission"].forEach(function (id) {
    $(id).addEventListener("input", renderInvoiceNumber);
  });

  // ---------------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------------
  function applyState(st) {
    S = st;
    logoData = st.logo && st.logo.dataUrl ? st.logo : null;
    issuer.setList(st.issuers);
    client.setList(st.clients);
    if (document.activeElement !== $("nextSeq")) $("nextSeq").value = S.nextSeq;
    if (document.activeElement !== $("nextQuoteSeq")) $("nextQuoteSeq").value = S.nextQuoteSeq;
    if (document.activeElement !== $("linkQuote")) fillQuoteSelect($("linkQuote"), linked && linked.seq);
    if (document.activeElement !== $("numPrefix")) {
      $("numPrefix").value = S.prefix;
      showPrefix(S.prefix);
    }
    $("currentUser").textContent = S.user;
    renderLogo();
    renderInvoiceNumber();
  }

  // Resynchronise au retour sur l'onglet : l'associé a pu générer une facture
  // ou modifier une entreprise entre-temps.
  function refreshState() {
    return api("GET", "state").then(applyState);
  }
  window.addEventListener("focus", function () {
    refreshState().catch(function () {
      /* silencieux : une erreur s'affichera à la prochaine action */
    });
  });

  function init(st) {
    attachDateMask($("dateEmission"));
    attachDateMask($("dateEcheance"));

    resetDates();

    var p = loadPrefs();
    mode = p.mode === "quote" ? "quote" : "invoice"; // avant tout persistSettings()
    applyState(st);
    showLinked(null);
    applyPrefs(p);
    addLine();
    setMode(mode);
    document.body.classList.remove("loading");
  }

  function resetDates() {
    var today = new Date();
    $("dateEmission").value = fmtDateInput(today);
    $("dateEcheance").value = fmtDateInput(addMonths(today, 1));
  }

  function applyPrefs(p) {
    if (p.devise) $("devise").value = p.devise;
    setAccent(p.accent);
    $("tvaNonApplicable").checked = !!p.tvaNonApplicable;

    Object.keys(DEFAULT_TERMS).forEach(function (f) {
      $(f).value = p.terms && p.terms[f] != null ? p.terms[f] : DEFAULT_TERMS[f];
    });

    issuer.refreshOptions(p.issuerId || "");
    client.refreshOptions(p.clientId || "");
    [issuer, client].forEach(function (party) {
      if (party.selectEl.value) party.selectEl.dispatchEvent(new Event("change"));
      else party.writeForm(party === issuer ? { pays: "France" } : null);
    });
    applyTvaVisibility();
  }

  api("GET", "state")
    .then(init)
    .catch(function (e) {
      $("bootError").textContent = "Impossible de charger les données partagées : " + errMsg(e);
      $("bootError").classList.remove("hidden");
    });
})();
