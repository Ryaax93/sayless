-- Expéditions Boxtal, en environnement Sandbox uniquement (28 novembre 2026). Migration seulement
-- additive : quatre tables, des index et des réglages nouveaux ; aucune table, ligne, déclencheur ou
-- index existant n'est modifié ni supprimé. Aucune donnée de client n'est écrite dans ces tables :
-- les coordonnées restent chiffrées dans order_contacts et ne sont lues qu'au moment d'un bordereau.
--
-- Points relais proposés par Boxtal pour une offre de transport : cache borné, sans donnée
-- personnelle (nom du commerce, adresse publique du point, position, horaires). Un point n'est
-- accepté au devis et au paiement que s'il a été renvoyé par Boxtal depuis moins de 24 heures.
-- Jamais copié dans les sauvegardes (tables recréées vides à la restauration).
CREATE TABLE relay_points (
  id TEXT PRIMARY KEY,
  offer TEXT NOT NULL,
  code TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  seen_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_relay_points_seen ON relay_points (seen_at);
--> statement-breakpoint
-- Recherche par offre, pays et code postal (aucune adresse de client) : liste ordonnée des points
-- et distances, gardée 6 heures pour rester dans les limites gratuites de Cloudflare et de Boxtal.
CREATE TABLE relay_searches (
  key TEXT PRIMARY KEY,
  ids TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
-- Bordereaux : une ligne par tentative d'achat auprès de Boxtal. Réservée AVANT l'appel (état
-- « requesting ») ; une réponse perdue la met « uncertain » et elle n'est jamais rachetée seule :
-- seul un webhook Boxtal portant son identifiant externe, ou une décision du fondateur sous Face ID,
-- la tranche. Un seul bordereau actif par commande (index unique partiel ci-dessous), même avec deux
-- appareils ou deux instances du Worker. Aucune donnée personnelle : référence Boxtal, offre, prix,
-- numéro et lien de suivi du transporteur, codes d'erreur courts. « test » : bordereau d'essai du
-- Sandbox demandé depuis l'écran Expéditions, sans commande (de l'expéditeur vers lui-même), un seul
-- actif à la fois.
CREATE TABLE shipping_labels (
  id TEXT PRIMARY KEY,
  order_id TEXT REFERENCES orders (id),
  purpose TEXT NOT NULL DEFAULT 'order' CHECK (purpose IN ('order', 'test')),
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  external_id TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL CHECK (mode IN ('sandbox')),
  method TEXT NOT NULL CHECK (method IN ('relay', 'home')),
  offer TEXT NOT NULL,
  pickup_point TEXT,
  state TEXT NOT NULL CHECK (state IN ('requesting', 'uncertain', 'created', 'rejected', 'failed', 'cancel_requested', 'cancelled')),
  boxtal_id TEXT UNIQUE,
  boxtal_status TEXT,
  price_ht_cents INTEGER,
  documents_at INTEGER,
  tracking_number TEXT,
  tracking_url TEXT,
  tracking_status TEXT,
  tracking_at INTEGER,
  final INTEGER NOT NULL DEFAULT 0 CHECK (final IN (0, 1)),
  error_code TEXT,
  error_field TEXT,
  requested_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  checked_at INTEGER,
  decided_at INTEGER,
  CHECK ((purpose = 'order' AND order_id IS NOT NULL) OR (purpose = 'test' AND order_id IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX ux_shipping_labels_active ON shipping_labels (order_id)
  WHERE state IN ('requesting', 'uncertain', 'created', 'cancel_requested');
--> statement-breakpoint
CREATE UNIQUE INDEX ux_shipping_labels_attempt ON shipping_labels (order_id, attempt);
--> statement-breakpoint
CREATE UNIQUE INDEX ux_shipping_labels_test ON shipping_labels (purpose)
  WHERE purpose = 'test' AND final = 0 AND state IN ('requesting', 'uncertain', 'created', 'cancel_requested');
--> statement-breakpoint
CREATE INDEX idx_shipping_labels_state ON shipping_labels (state, checked_at);
--> statement-breakpoint
-- Webhooks Boxtal reçus (signature vérifiée) : un événement n'est appliqué qu'une fois, même si
-- Boxtal le renvoie (jusqu'à 10 fois en 24 heures). Ni corps, ni adresse, ni donnée de client.
CREATE TABLE boxtal_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  label_id TEXT,
  received_at INTEGER NOT NULL,
  result TEXT NOT NULL
);
--> statement-breakpoint
-- Réglages d'expédition, modifiables dans STUDIO (Face ID). Boxtal reste coupé (« off ») tant que
-- le fondateur ne l'active pas en Sandbox ; aucun mode production n'existe dans cette version.
-- Offres envisagées par le fondateur, sous réserve de disponibilité et de validation tarifaire :
-- Chrono 2Shop Direct (point relais) et Mondial Relay domicile. Colis par défaut à confirmer après
-- pesée d'un hoodie emballé. Expéditeur : saisi dans STUDIO, chiffré (jamais dans Git).
INSERT INTO settings (key, value) VALUES
  ('boxtal_mode', 'off'),
  ('boxtal_offer_relay', 'CHRP-Chrono2ShopDirect'),
  ('boxtal_offer_home', 'MONR-DomicileFrance'),
  ('boxtal_parcel', '{"weight_kg":1,"length_cm":35,"width_cm":28,"height_cm":6}'),
  ('boxtal_label_format', 'PDF_A4'),
  ('boxtal_content', 'content:v1:40110'),
  ('boxtal_sender', ''),
  ('boxtal_subscriptions', ''),
  ('boxtal_last_webhook_at', ''),
  ('relay_last_ok_at', ''),
  ('relay_last_error', '');
