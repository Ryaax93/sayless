-- Corrections du contre-audit Boxtal de Work (29 novembre 2026, BX-R1 à BX-R7). Migration seulement
-- additive : cinq colonnes (valeur par défaut ou vide) et une table nouvelle ; aucune table, ligne,
-- déclencheur ou index existant n'est modifié ni supprimé. Le réglage boxtal_mode n'est pas touché :
-- le mode existant est conservé (coupé par défaut depuis 0012 ; un Sandbox déjà actif le reste).
--
-- Transitions des bordereaux : chaque changement d'état pose une marque unique (mark) et augmente
-- la version (rev). Journal, étapes de commande, e-mail et notifications du même lot ne sont écrits
-- que si cette marque est bien celle de la ligne : tout ou rien, même avec deux instances du Worker.
-- tracking_event_at : date fournie par le transporteur pour le statut retenu (NULL si absente),
-- pour qu'un événement plus ancien ne fasse jamais reculer le suivi. incident_seq et incident_key :
-- numéro et identité (statut et date du transporteur) du dernier incident de transport, pour une
-- seule alerte par incident, même relu plusieurs fois, y compris après la livraison.
ALTER TABLE shipping_labels ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE shipping_labels ADD COLUMN mark TEXT;
--> statement-breakpoint
ALTER TABLE shipping_labels ADD COLUMN tracking_event_at INTEGER;
--> statement-breakpoint
ALTER TABLE shipping_labels ADD COLUMN incident_seq INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE shipping_labels ADD COLUMN incident_key TEXT;
--> statement-breakpoint
-- Abonnements aux webhooks Boxtal : une ligne par application (empreinte de la clé d'accès, jamais
-- la clé), type d'événement et adresse de rappel. Le bail (lease_owner, lease_until) garantit
-- qu'une seule instance crée un abonnement, même avec deux appareils ; une réponse perdue laisse la
-- ligne « uncertain » et la liste de Boxtal est relue avant toute nouvelle création. secret_fp :
-- empreinte HMAC du secret du Worker utilisé à la création (jamais le secret) ; une empreinte
-- différente signale une rotation du secret. verified_at : dernier webhook de ce type reçu avec une
-- signature valide (preuve que l'abonnement utilise le secret actuel).
CREATE TABLE boxtal_subscriptions (
  app_fp TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('DOCUMENT_CREATED', 'TRACKING_CHANGED')),
  callback_url TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'uncertain', 'suspended', 'failed')),
  boxtal_id TEXT,
  secret_fp TEXT,
  error_code TEXT,
  lease_owner TEXT,
  lease_until INTEGER,
  updated_at INTEGER NOT NULL,
  verified_at INTEGER,
  PRIMARY KEY (app_fp, event_type, callback_url)
);
