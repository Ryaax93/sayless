-- Second contre-audit Boxtal de Work (29 novembre 2026, BX2-R1 et BX2-R2). Migration seulement
-- additive : deux colonnes et une table nouvelles ; aucune table, ligne, déclencheur ou index existant
-- n'est modifié ni supprimé. Le réglage boxtal_mode n'est pas touché : le mode existant est conservé.
--
-- Abonnements aux webhooks : la tentative de création est enregistrée AVANT l'appel à Boxtal
-- (attempt_id, attempt_at), par une écriture conditionnelle (propriétaire du bail, bail encore valable
-- à l'heure de l'écriture). Une tentative en cours ou d'issue inconnue n'est jamais relancée
-- automatiquement : elle se rapproche par la liste de Boxtal, ou par ta confirmation après une
-- quarantaine de dix minutes.
ALTER TABLE boxtal_subscriptions ADD COLUMN attempt_id TEXT;
--> statement-breakpoint
ALTER TABLE boxtal_subscriptions ADD COLUMN attempt_at INTEGER;
--> statement-breakpoint
-- Retenues de restauration : une copie ne connaît pas les bordereaux achetés après elle. Chaque
-- commande présente dans une copie restaurée est retenue (« pending ») : aucun bordereau ne peut être
-- acheté pour elle avant ta décision sous Face ID, après recherche dans Boxtal (journalisée). Une
-- nouvelle restauration remet en attente toutes les commandes de sa copie. La restauration crée
-- elle-même cette table si la copie est antérieure à cette migration (même définition).
CREATE TABLE IF NOT EXISTS shipping_restore_holds (
  order_id TEXT PRIMARY KEY,
  restored_at INTEGER NOT NULL,
  backup_at INTEGER,
  state TEXT NOT NULL CHECK (state IN ('pending', 'cleared')),
  decision TEXT CHECK (decision IN ('absent', 'exists')),
  decided_at INTEGER,
  actor TEXT
);
