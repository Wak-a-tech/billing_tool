// API partagée du générateur de devis et factures (Cloudflare Pages Functions + D1).
// L'utilisateur authentifié est fourni par _middleware.js (context.data.user).

const MAX_LOGO_CHARS = 1_500_000; // D1 limite une valeur à ~2 Mo
const MAX_PARTY_CHARS = 20_000;
const MAX_SNAPSHOT_CHARS = 200_000;
const ISSUER_FIELDS = ["raisonSociale", "rue", "cp", "ville", "pays", "formeJuridique", "capital", "siren", "siret", "rcs", "tvaIntra", "email", "telephone", "iban", "bic"];
const CLIENT_FIELDS = ["raisonSociale", "nomPrenom", "adresse", "telephone", "email", "siren"];
const CURRENCIES = ["EUR", "USD", "GBP", "CHF"];
// Textes libres communs aux deux documents, puis propres à chacun.
const COMMON_TEXTS = ["subject", "servicePeriod", "paymentMethod", "legalTerms", "mentions"];
const QUOTE_TEXTS = ["exclusions", "paymentDelay"];
const MILESTONE_TYPES = ["acompte", "intermediaire", "solde", "options"];

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function json(data, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch (e) {
    throw new HttpError(400, "Corps JSON invalide");
  }
}

function normPrefix(p) {
  const v = String(p || "").trim().toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 12);
  return v || "WAK";
}

function cleanParty(kind, data) {
  const fields = kind === "issuer" ? ISSUER_FIELDS : CLIENT_FIELDS;
  const out = {};
  fields.forEach((f) => {
    out[f] = data && data[f] != null ? String(data[f]).slice(0, 2000) : "";
  });
  return out;
}

function isIsoDate(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + "T00:00:00Z"));
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// Échéancier d'un devis : un acompte et un solde au plus, autant de
// facturations intermédiaires que voulu. `mode` : pourcentage du total HT,
// montant HT, ou (solde uniquement) tout ce qui reste. Les étapes « options »
// n'ont pas de montant : il dépend des quantités réelles, hors total du devis.
function cleanMilestones(list) {
  const seen = new Set();
  const count = { acompte: 0, intermediaire: 0, solde: 0, options: 0 };
  return (Array.isArray(list) ? list : []).slice(0, 50).map((m) => {
    if (!m || !MILESTONE_TYPES.includes(m.type)) throw new HttpError(400, "Type d'échéance invalide");
    const id = String(m.id || "");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || seen.has(id)) throw new HttpError(400, "Échéance invalide");
    seen.add(id);
    count[m.type]++;
    if ((m.type === "acompte" || m.type === "solde") && count[m.type] > 1) {
      throw new HttpError(400, "Un seul acompte et un seul solde sont possibles par devis");
    }
    if (!isIsoDate(m.date)) throw new HttpError(400, "Date de facturation invalide dans l'échéancier");
    if (m.type === "options") return { id, type: m.type, date: m.date, mode: "usage", value: 0 };
    if (m.mode === "rest" && m.type === "solde") return { id, type: m.type, date: m.date, mode: "rest", value: 0 };
    if (m.mode !== "percent" && m.mode !== "amount") throw new HttpError(400, "Échéance invalide");
    const value = num(m.value);
    if (value <= 0 || (m.mode === "percent" && value > 100)) {
      throw new HttpError(400, "Montant ou pourcentage invalide dans l'échéancier");
    }
    return { id, type: m.type, date: m.date, mode: m.mode, value };
  });
}

// Part HT d'une facture qui correspond aux options du devis (en plus du devis).
function optionsSubtotal(lines) {
  return lines.reduce((s, l) => s + (l.option ? l.qty * l.pu * (1 - l.discount / 100) : 0), 0);
}

// Valide le contenu d'un document et recalcule les totaux côté serveur.
function cleanSnapshot(s, kind) {
  if (!s || typeof s !== "object") throw new HttpError(400, "Document manquant");
  if (!isIsoDate(s.issueDate) || !isIsoDate(s.dueDate)) throw new HttpError(400, "Dates invalides");
  const currency = CURRENCIES.includes(s.currency) ? s.currency : "EUR";
  const noTva = !!s.noTva;
  const lines = (Array.isArray(s.lines) ? s.lines : []).slice(0, 500).map((l) => ({
    description: String((l && l.description) || "").slice(0, 2000),
    qty: num(l && l.qty),
    unit: String((l && l.unit) || "").slice(0, 30),
    pu: num(l && l.pu),
    discount: Math.min(100, Math.max(0, num(l && l.discount))),
    tva: num(l && l.tva),
    ...(l && l.option ? { option: true } : {}),
  }));
  // Sur un devis, une option n'a qu'un prix unitaire : elle ne compte pas dans le total.
  if (kind === "quote") lines.forEach((l) => l.option && (l.qty = 0));
  const snapshot = {
    issueDate: s.issueDate,
    dueDate: s.dueDate,
    currency,
    noTva,
    issuer: cleanParty("issuer", s.issuer),
    client: cleanParty("client", s.client),
    lines,
  };
  COMMON_TEXTS.concat(kind === "quote" ? QUOTE_TEXTS : []).forEach((f) => {
    snapshot[f] = String(s[f] || "").trim().slice(0, 5000);
  });
  if (kind === "quote") {
    // Couleur des encarts du PDF ; un devis sans couleur garde la présentation d'origine.
    if (/^#[0-9a-f]{6}$/i.test(s.accent)) snapshot.accent = s.accent.toLowerCase();
    snapshot.milestones = cleanMilestones(s.milestones);
    if (snapshot.milestones.some((m) => m.type === "options") && !lines.some((l) => l.option)) {
      throw new HttpError(400, "L'échéancier prévoit des options, mais aucune ligne n'est en option");
    }
  }

  let subtotal = 0;
  let tvaTotal = 0;
  lines.forEach((l) => {
    const amt = l.qty * l.pu * (1 - l.discount / 100);
    subtotal += amt;
    if (!noTva && l.tva > 0) tvaTotal += amt * (l.tva / 100);
  });
  return { snapshot, subtotal, tvaTotal, total: subtotal + (noTva ? 0 : tvaTotal) };
}

async function getSetting(db, key, fallback) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? JSON.parse(row.value) : fallback;
}

async function putSetting(db, key, value, user) {
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_by) VALUES (?1, ?2, ?3)
       ON CONFLICT (key) DO UPDATE SET value = ?2, updated_by = ?3,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    )
    .bind(key, JSON.stringify(value), user)
    .run();
}

async function upsertParty(db, id, kind, data, user) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new HttpError(400, "Identifiant invalide");
  if (kind !== "issuer" && kind !== "client") throw new HttpError(400, "Type d'entreprise invalide");
  const clean = JSON.stringify(cleanParty(kind, data));
  if (clean.length > MAX_PARTY_CHARS) throw new HttpError(413, "Entreprise trop volumineuse");
  await db
    .prepare(
      `INSERT INTO parties (id, kind, data, updated_by) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (id) DO UPDATE SET kind = ?2, data = ?3, updated_by = ?4,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    )
    .bind(id, kind, clean, user)
    .run();
}

async function getState(db, user) {
  const [counter, quoteCounter, quotes, parties, prefix, logo] = await Promise.all([
    db.prepare("SELECT next_seq FROM counter WHERE id = 1").first(),
    db.prepare("SELECT next_seq FROM quote_counter WHERE id = 1").first(),
    listQuotes(db),
    db.prepare("SELECT id, kind, data FROM parties ORDER BY rowid").all(),
    getSetting(db, "prefix", "WAK"),
    getSetting(db, "logo", null),
  ]);
  const issuers = [];
  const clients = [];
  parties.results.forEach((r) => {
    const item = Object.assign({ id: r.id }, JSON.parse(r.data));
    (r.kind === "issuer" ? issuers : clients).push(item);
  });
  return { user, nextSeq: counter.next_seq, nextQuoteSeq: quoteCounter.next_seq, quotes, prefix, logo, issuers, clients };
}

async function listQuotes(db) {
  const { results } = await db
    .prepare(
      `SELECT q.seq, q.number, q.version, q.issue_date, q.valid_until, q.subject, q.issuer_name, q.client_name,
              q.currency, q.subtotal, q.tva_total, q.total, q.created_at, q.created_by,
              COUNT(i.seq) AS invoice_count,
              COALESCE(SUM(i.subtotal - COALESCE((
                SELECT SUM(json_extract(l.value, '$.qty') * json_extract(l.value, '$.pu')
                           * (1 - json_extract(l.value, '$.discount') / 100.0))
                FROM json_each(i.snapshot, '$.lines') l WHERE json_extract(l.value, '$.option')
              ), 0)), 0) AS invoiced -- hors options
       FROM quotes q LEFT JOIN invoices i ON i.quote_seq = q.seq
       GROUP BY q.seq ORDER BY q.seq DESC`
    )
    .all();
  return results;
}

// Devis complet avec les factures qui lui sont reliées.
async function getQuote(db, seq) {
  const row = await db.prepare("SELECT * FROM quotes WHERE seq = ?").bind(seq).first();
  if (!row) throw new HttpError(404, "Devis introuvable");
  row.snapshot = JSON.parse(row.snapshot);
  const { results } = await db
    .prepare(
      `SELECT seq, number, issue_date, subtotal, total, currency, milestone_id, snapshot
       FROM invoices WHERE quote_seq = ? ORDER BY seq`
    )
    .bind(seq)
    .all();
  const versions = await db
    .prepare(
      `SELECT version, issue_date, currency, total, created_at, created_by
       FROM quote_versions WHERE quote_seq = ? ORDER BY version DESC`
    )
    .bind(seq)
    .all();
  row.versions = versions.results;
  row.invoices = results.map((i) => Object.assign(i, { snapshot: JSON.parse(i.snapshot) }));
  return row;
}

// Même principe que les factures : numéro et enregistrement dans une seule
// transaction. Format : PRÉFIXE-D-AAAA-xxxx.
async function createQuote(db, body, user) {
  const { snapshot, subtotal, tvaTotal, total } = cleanSnapshot(body && body.snapshot, "quote");
  const snapJson = JSON.stringify(snapshot);
  if (snapJson.length > MAX_SNAPSHOT_CHARS) throw new HttpError(413, "Devis trop volumineux");
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO quotes (seq, number, issue_date, valid_until, subject, issuer_name, client_name,
                             currency, subtotal, tva_total, total, snapshot, created_by)
         SELECT c.next_seq,
                COALESCE((SELECT json_extract(value, '$') FROM settings WHERE key = 'prefix'), 'WAK')
                  || '-D-' || ?1 || '-' || printf('%04d', c.next_seq),
                ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12
         FROM quote_counter c WHERE c.id = 1
         RETURNING seq, number, created_at`
      )
      .bind(
        snapshot.issueDate.slice(0, 4),
        snapshot.issueDate,
        snapshot.dueDate,
        snapshot.subject || null,
        snapshot.issuer.raisonSociale || null,
        snapshot.client.raisonSociale || snapshot.client.nomPrenom || null,
        snapshot.currency,
        subtotal,
        tvaTotal,
        total,
        snapJson,
        user
      ),
    db.prepare("UPDATE quote_counter SET next_seq = next_seq + 1 WHERE id = 1"),
  ]);
  const row = inserted.results[0];
  return { seq: row.seq, number: row.number, version: 1, createdAt: row.created_at, nextSeq: row.seq + 1, snapshot };
}

// Numéro affiché : la version n'apparaît qu'à partir de la deuxième.
function quoteNumber(q) {
  return q.number + (q.version > 1 ? " · v" + q.version : "");
}

// Remplace le contenu d'un devis. Le numéro ne change pas ; la version
// précédente est archivée dans la même transaction. Refusé si une facture est
// reliée, ou si quelqu'un d'autre a modifié le devis entre-temps.
async function updateQuote(db, seq, body, user) {
  const { snapshot, subtotal, tvaTotal, total } = cleanSnapshot(body && body.snapshot, "quote");
  const snapJson = JSON.stringify(snapshot);
  if (snapJson.length > MAX_SNAPSHOT_CHARS) throw new HttpError(413, "Devis trop volumineux");
  const base = parseInt(body.version, 10) || 0;
  const editable = "seq = ? AND version = ? AND NOT EXISTS (SELECT 1 FROM invoices WHERE quote_seq = quotes.seq)";
  const [, updated] = await db.batch([
    db
      .prepare(
        `INSERT INTO quote_versions (quote_seq, version, issue_date, currency, total, snapshot, created_at, created_by)
         SELECT seq, version, issue_date, currency, total, snapshot, created_at, created_by
         FROM quotes WHERE ${editable}`
      )
      .bind(seq, base),
    db
      .prepare(
        `UPDATE quotes SET version = version + 1, issue_date = ?, valid_until = ?, subject = ?, issuer_name = ?,
           client_name = ?, currency = ?, subtotal = ?, tva_total = ?, total = ?, snapshot = ?, created_by = ?,
           created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE ${editable} RETURNING seq, number, version`
      )
      .bind(
        snapshot.issueDate,
        snapshot.dueDate,
        snapshot.subject || null,
        snapshot.issuer.raisonSociale || null,
        snapshot.client.raisonSociale || snapshot.client.nomPrenom || null,
        snapshot.currency,
        subtotal,
        tvaTotal,
        total,
        snapJson,
        user,
        seq,
        base
      ),
  ]);
  const row = updated.results[0];
  if (!row) {
    const quote = await getQuote(db, seq);
    throw new HttpError(
      409,
      quote.invoices.length
        ? "Une facture est reliée au devis " + quote.number + " : il ne peut plus être modifié."
        : "Le devis " + quote.number + " a été modifié entre-temps. Rouvrez-le depuis l'historique."
    );
  }
  return { ...row, snapshot };
}

async function getQuoteVersion(db, seq, version) {
  const row = await db
    .prepare(
      `SELECT q.number, v.version, v.snapshot FROM quote_versions v JOIN quotes q ON q.seq = v.quote_seq
       WHERE v.quote_seq = ? AND v.version = ?`
    )
    .bind(seq, version)
    .first();
  if (!row) throw new HttpError(404, "Version introuvable");
  row.snapshot = JSON.parse(row.snapshot);
  return row;
}

// Vérifie qu'une facture peut être reliée à ce devis (et à cette échéance).
async function checkLink(db, quoteSeq, milestoneId, invoice, exceptSeq) {
  const quote = await getQuote(db, parseInt(quoteSeq, 10));
  if (quote.currency !== invoice.currency || quote.snapshot.noTva !== invoice.noTva) {
    throw new HttpError(409, "La facture et le devis " + quote.number + " n'ont pas la même devise ou le même régime de TVA.");
  }
  let milestone = null;
  if (milestoneId) {
    milestone = quote.snapshot.milestones.find((m) => m.id === milestoneId);
    if (!milestone) throw new HttpError(400, "Échéance introuvable dans le devis " + quote.number);
    const taken = quote.invoices.find((i) => i.milestone_id === milestoneId && i.seq !== exceptSeq);
    if (taken) {
      throw new HttpError(409, "Cette échéance est déjà reliée à la facture " + taken.number + ". Détachez-la d'abord si elle a été annulée.");
    }
  }
  return { quote, milestone };
}

// Relie, déplace ou détache une facture déjà émise. Le contenu archivé de la
// facture n'est pas modifié : son PDF reste identique à celui envoyé au client.
async function linkInvoice(db, seq, body) {
  const inv = await db.prepare("SELECT seq, currency, snapshot FROM invoices WHERE seq = ?").bind(seq).first();
  if (!inv) throw new HttpError(404, "Facture introuvable");
  const quoteSeq = (body && body.quoteSeq) || null;
  const milestoneId = (quoteSeq && body.milestoneId) || null;
  if (quoteSeq) {
    const noTva = !!JSON.parse(inv.snapshot).noTva;
    await checkLink(db, quoteSeq, milestoneId, { currency: inv.currency, noTva }, inv.seq);
  }
  await db
    .prepare("UPDATE invoices SET quote_seq = ?, milestone_id = ? WHERE seq = ?")
    .bind(quoteSeq ? parseInt(quoteSeq, 10) : null, milestoneId, seq)
    .run();
  return { ok: true };
}

// Attribue le prochain numéro et enregistre la facture en une seule
// transaction : deux personnes qui génèrent en même temps obtiennent
// forcément deux numéros différents, sans trou.
async function createInvoice(db, body, user) {
  const { snapshot, subtotal, tvaTotal, total } = cleanSnapshot(body && body.snapshot, "invoice");
  let quoteSeq = null;
  let milestoneId = null;
  if (body.quoteSeq) {
    const { quote, milestone } = await checkLink(db, body.quoteSeq, body.milestoneId, snapshot);
    if (body.quoteVersion && body.quoteVersion !== quote.version) {
      throw new HttpError(409, "Le devis " + quote.number + " a été modifié entre-temps. Pré-remplissez à nouveau la facture.");
    }
    const already = quote.invoices.reduce((s, i) => s + i.subtotal - optionsSubtotal(i.snapshot.lines), 0);
    const added = subtotal - optionsSubtotal(snapshot.lines);
    if (!body.force && added > 0 && already + added > quote.subtotal + 0.05) {
      throw new HttpError(409, "Avec cette facture, le total facturé dépasse le montant du devis " + quote.number + ".", "over");
    }
    quoteSeq = quote.seq;
    snapshot.quote = { number: quoteNumber(quote), issueDate: quote.issue_date };
    if (milestone) {
      milestoneId = milestone.id;
      snapshot.milestoneType = milestone.type;
    }
  }
  const snapJson = JSON.stringify(snapshot);
  if (snapJson.length > MAX_SNAPSHOT_CHARS) throw new HttpError(413, "Facture trop volumineuse");
  const year = snapshot.issueDate.slice(0, 4);

  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO invoices (seq, number, issue_date, due_date, issuer_name, client_name,
                               currency, subtotal, tva_total, total, snapshot, created_by,
                               quote_seq, milestone_id)
         SELECT c.next_seq,
                COALESCE((SELECT json_extract(value, '$') FROM settings WHERE key = 'prefix'), 'WAK')
                  || '-' || ?1 || '-' || printf('%04d', c.next_seq),
                ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13
         FROM counter c WHERE c.id = 1
         RETURNING seq, number, created_at`
      )
      .bind(
        year,
        snapshot.issueDate,
        snapshot.dueDate,
        snapshot.issuer.raisonSociale || null,
        snapshot.client.raisonSociale || snapshot.client.nomPrenom || null,
        snapshot.currency,
        subtotal,
        tvaTotal,
        total,
        snapJson,
        user,
        quoteSeq,
        milestoneId
      ),
    db.prepare("UPDATE counter SET next_seq = next_seq + 1 WHERE id = 1"),
  ]);
  const row = inserted.results[0];
  return { seq: row.seq, number: row.number, createdAt: row.created_at, nextSeq: row.seq + 1, snapshot };
}

async function setCounter(db, body, kind) {
  const [counter, table, label] =
    kind === "quote" ? ["quote_counter", "quotes", "le devis"] : ["counter", "invoices", "la facture"];
  const n = parseInt(body && body.nextSeq, 10);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, "Numéro de séquence invalide");
  const max = await db.prepare(`SELECT COALESCE(MAX(seq), 0) AS m FROM ${table}`).first();
  if (n <= max.m) {
    throw new HttpError(409, "Le numéro " + n + " est déjà utilisé : " + label + " n°" + max.m + " existe déjà.");
  }
  await db.prepare(`UPDATE ${counter} SET next_seq = ? WHERE id = 1`).bind(n).run();
  return { nextSeq: n };
}

// Import des données d'une ancienne version locale (fusion, sans écraser le compteur).
async function importLocal(db, body, user) {
  let count = 0;
  for (const kind of ["issuer", "client"]) {
    const list = (body && body[kind === "issuer" ? "issuers" : "clients"]) || [];
    if (!Array.isArray(list)) continue;
    for (const item of list.slice(0, 1000)) {
      if (!item || !item.id) continue;
      await upsertParty(db, String(item.id), kind, item, user);
      count++;
    }
  }
  if (body && body.logo && typeof body.logo.dataUrl === "string") {
    await putLogo(db, body.logo, user);
  }
  return { imported: count };
}

async function putLogo(db, logo, user) {
  if (logo === null) {
    await db.prepare("DELETE FROM settings WHERE key = 'logo'").run();
    return;
  }
  if (!logo || typeof logo.dataUrl !== "string" || !logo.dataUrl.startsWith("data:image/")) {
    throw new HttpError(400, "Logo invalide");
  }
  if (logo.dataUrl.length > MAX_LOGO_CHARS) throw new HttpError(413, "Logo trop lourd (max ~1 Mo)");
  await putSetting(db, "logo", { dataUrl: logo.dataUrl, w: num(logo.w), h: num(logo.h) }, user);
}

async function route(request, env, user, segs) {
  const db = env.DB;
  const m = request.method;
  const [a, b, c] = segs;

  if (a === "state" && m === "GET") return json(await getState(db, user));

  if (a === "counter" && m === "PUT") {
    return json(await setCounter(db, await readJson(request), b === "quotes" ? "quote" : "invoice"));
  }

  if (a === "settings" && b === "prefix" && m === "PUT") {
    const body = await readJson(request);
    const prefix = normPrefix(body.value);
    await putSetting(db, "prefix", prefix, user);
    return json({ prefix });
  }
  if (a === "settings" && b === "logo" && m === "PUT") {
    const body = await readJson(request);
    await putLogo(db, body.value, user);
    return json({ ok: true });
  }

  if (a === "parties" && b && m === "PUT") {
    const body = await readJson(request);
    await upsertParty(db, b, body.kind, body.data, user);
    return json({ ok: true });
  }
  if (a === "parties" && b && m === "DELETE") {
    await db.prepare("DELETE FROM parties WHERE id = ?").bind(b).run();
    return json({ ok: true });
  }

  if (a === "invoices" && !b && m === "GET") {
    const { results } = await db
      .prepare(
        `SELECT i.seq, i.number, i.issue_date, i.due_date, i.issuer_name, i.client_name, i.currency,
                i.subtotal, i.tva_total, i.total, i.created_at, i.created_by,
                i.quote_seq, i.milestone_id, q.number AS quote_number
         FROM invoices i LEFT JOIN quotes q ON q.seq = i.quote_seq ORDER BY i.seq DESC`
      )
      .all();
    return json({ invoices: results });
  }
  if (a === "invoices" && !b && m === "POST") return json(await createInvoice(db, await readJson(request), user), 201);
  if (a === "invoices" && b && c === "quote" && m === "PUT") {
    return json(await linkInvoice(db, parseInt(b, 10), await readJson(request)));
  }
  if (a === "invoices" && b && !c && m === "GET") {
    const row = await db.prepare("SELECT * FROM invoices WHERE seq = ?").bind(parseInt(b, 10)).first();
    if (!row) throw new HttpError(404, "Facture introuvable");
    row.snapshot = JSON.parse(row.snapshot);
    return json(row);
  }

  if (a === "quotes" && !b && m === "POST") return json(await createQuote(db, await readJson(request), user), 201);
  if (a === "quotes" && b && !c && m === "PUT") {
    return json(await updateQuote(db, parseInt(b, 10), await readJson(request), user));
  }
  if (a === "quotes" && b && c === "versions" && m === "GET") {
    return json(await getQuoteVersion(db, parseInt(b, 10), parseInt(segs[3], 10)));
  }
  if (a === "quotes" && b && !c && m === "GET") return json(await getQuote(db, parseInt(b, 10)));

  if (a === "import" && m === "POST") return json(await importLocal(db, await readJson(request), user));

  throw new HttpError(404, "Route inconnue");
}

export async function onRequest(context) {
  const { request, env, params, data } = context;
  const segs = Array.isArray(params.path) ? params.path : params.path ? [params.path] : [];
  try {
    return await route(request, env, data.user, segs);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message, code: e.code }, e.status);
    if (/UNIQUE constraint failed: invoices\.quote_seq/.test(String(e && e.message))) {
      return json({ error: "Cette échéance vient d'être facturée par quelqu'un d'autre." }, 409);
    }
    throw e;
  }
}
