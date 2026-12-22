-- Un devis modifié garde son numéro et passe à la version suivante.
ALTER TABLE quotes ADD COLUMN version INTEGER NOT NULL DEFAULT 1;

-- Versions remplacées, conservées telles qu'envoyées au client.
CREATE TABLE quote_versions (
  quote_seq INTEGER NOT NULL REFERENCES quotes (seq),
  version INTEGER NOT NULL,
  issue_date TEXT NOT NULL,
  currency TEXT NOT NULL,
  total REAL NOT NULL,
  snapshot TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (quote_seq, version)
);
