-- Compteur de devis partagé, indépendant de celui des factures.
CREATE TABLE quote_counter (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_seq INTEGER NOT NULL CHECK (next_seq >= 1)
);
INSERT INTO quote_counter (id, next_seq) VALUES (1, 1);

-- Historique des devis émis. `snapshot` contient tout ce qu'il faut pour
-- régénérer le PDF, y compris l'échéancier de paiement (milestones).
CREATE TABLE quotes (
  seq INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  issue_date TEXT NOT NULL,
  valid_until TEXT NOT NULL,
  subject TEXT,
  issuer_name TEXT,
  client_name TEXT,
  currency TEXT NOT NULL,
  subtotal REAL NOT NULL,
  tva_total REAL NOT NULL,
  total REAL NOT NULL,
  snapshot TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_by TEXT NOT NULL
);

-- Lien facture -> devis (facultatif), et échéance du devis que la facture règle.
ALTER TABLE invoices ADD COLUMN quote_seq INTEGER REFERENCES quotes (seq);
ALTER TABLE invoices ADD COLUMN milestone_id TEXT;
CREATE INDEX invoices_quote ON invoices (quote_seq);
-- Une échéance ne peut être facturée qu'une fois, même si deux personnes
-- cliquent en même temps.
CREATE UNIQUE INDEX invoices_milestone ON invoices (quote_seq, milestone_id)
  WHERE milestone_id IS NOT NULL;
