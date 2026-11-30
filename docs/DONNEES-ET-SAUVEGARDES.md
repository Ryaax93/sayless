# Zones livrées, conservation des données et sauvegardes — décisions du 24 novembre 2026

Décisions du fondateur appliquées dans `backend/` (migration `0003_decisions_fondateur.sql`, tests `tests/backend/decisions.test.mjs`). Les durées de conservation sont une **proposition** : la purge automatique reste coupée (`retention_enabled = 0`) jusqu’à sa validation.

## Zones livrées

Lancement : **France métropolitaine hors Corse**. Corse, Monaco et outre-mer sont refusés avant le paiement (`422 destination_not_supported`). Une adresse hors zone saisie sur la page Stripe met la commande « à vérifier » après le paiement : pas d’étiquette, pas de remboursement automatique, alerte critique.

| Zone | Constat (sources ci-dessous) | Pour l’inclure |
| --- | --- | --- |
| Corse | Colissimo domicile au même tarif que le continent, environ 2 jours ; pas d’indemnisation de retard vers la Corse dans les conditions professionnelles Colissimo ; Chronopost facture un supplément ; des points Mondial Relay existent en Corse, mais suppléments et délais dépendent du contrat | Vérifier les conditions du transporteur choisi, puis retirer `20` des préfixes exclus |
| Monaco | Même territoire douanier que la France, aucune formalité ; Colissimo domicile sur la grille « France métropolitaine, Monaco, Andorre » ; livraison en point de retrait incertaine (la grille point de retrait ne vise que la métropole) | Confirmer avec le transporteur, puis ajouter `MC` aux pays autorisés (et dans la session Stripe) |
| Outre-mer | Hors lancement | — |

## Conservation des données personnelles (proposition)

Principe CNIL : suppression à la fin du contrat, archive intermédiaire séparée seulement pour une obligation légale ou la preuve d’un litige, dans la limite du délai applicable. Point de départ : la livraison confirmée, à défaut le paiement.

| Données | Pourquoi | Durée proposée | Fondement |
| --- | --- | --- | --- |
| E-mail, téléphone, adresse, nom du destinataire | Préparer, livrer, suivre, rétractation (14 jours), retours | Actives jusqu’à 90 jours après la livraison | Exécution du contrat |
| Les mêmes, archivées (chiffrées, consultation explicite et journalisée) | Garantie légale de conformité : 2 ans après la livraison, 30 mois après une réparation | Supprimées 913 jours (2 ans et 6 mois) après la livraison | Code de la consommation ; CNIL, archive intermédiaire |
| Nom du client, montant, date, référence, remboursements | Livre des recettes, pièces comptables | 10 ans après la clôture de l’exercice | Code de commerce, art. L123-22 |
| Suivi d’expédition sans adresse (référence, dates) | Litiges de transport | 5 ans | Code de commerce, art. L110-4 |
| Lien de suivi du transporteur (peut contenir le numéro du colis, un code postal ou un jeton) | Suivi par le client et par toi | **Proposition (30 novembre)** : jusqu’à 90 jours après la livraison, puis effacé de `shipping_labels`, réeffacé après une restauration. Aujourd’hui conservé sans limite, aussi dans le journal des étapes : décision à prendre ([BOXTAL.md](BOXTAL.md#5-données-et-secrets)) | Exécution du contrat |
| Traces d’accès aux coordonnées et de connexion à STUDIO | Sécurité | 1 an | CNIL, recommandation sur la journalisation (6 mois à 1 an) |
| Journal des opérations (stock, remboursements, exports), sans donnée client | Contrôle interne, comptabilité | 10 ans | Avec la comptabilité |
| Empreintes anti-abus (aucune adresse IP stockée) | Limiter les abus | 30 jours (réservations), 2 jours (limites) | Minimisation |
| Données de carte | Jamais chez SAYLESS | — | Traitées par Stripe |
| Prospection | Aucune newsletter à ce stade | 3 ans après le dernier contact, si un jour | CNIL |

## Stock visible par le navigateur

`GET /api/stock` ne donne plus de quantité par taille : seulement l’état de chaque taille et la quantité commandable (plafonnée au maximum par commande, 1 au lancement). Le total du drop, affiché par la boutique, reste exact. Le serveur contrôle toujours le stock réel à chaque devis et à chaque réservation.

## Sauvegardes chiffrées hors de la base principale

| Niveau | Quoi | Où | Coût |
| --- | --- | --- | --- |
| 1 | Retour arrière natif de D1 (Time Travel), 7 jours : **protocole obligatoire** ci-dessous | Cloudflare D1 | Gratuit |
| 2 | Copie quotidienne chiffrée après 3 h (heure de Paris) ; 30 quotidiennes + 12 mensuelles | Workers KV `BACKUPS`, séparé de la base (offre gratuite : 1 Go, 1 000 écritures par jour) | Gratuit |
| 3 | Copie hors Cloudflare chaque semaine : téléchargement depuis STUDIO (confirmation Face ID, journalisé) vers ton propre support | Ton stockage personnel | Gratuit |

- **Chiffrement** : compression gzip, AES-256-GCM, clé enveloppée par RSA-OAEP 3072 avec ta **clé publique**. La clé privée est créée sur ton ordinateur (`scripts/generate-secrets.mjs`) et n’en sort jamais : ni Cloudflare, ni GitHub, ni le chat ne peuvent relire une copie. Garde-la en deux exemplaires hors ligne : sans elle, les copies sont illisibles.
- **Cohérence** (corrigé le 25 novembre après la revue de Work) : toutes les tables sont lues en **un seul lot D1**, donc dans le même instant, même pendant une vente. L’image est contrôlée avant d’être scellée : stock égal au registre, réservations et ventes cohérentes, aucune ligne orpheline.
- **Vérification** : chaque copie est relue après écriture et comparée (empreinte SHA-256 dans l’en-tête). Les anciennes copies ne sont retirées qu’après une copie vérifiée : une copie défectueuse ne remplace jamais une bonne.
- **Restauration** (testée : D06, R05, R06, U09) : base vide → tables → données par lots → index et déclencheurs → contrôles de cohérence. Le basculement vers la base restaurée ne se fait qu’avec ton accord.
- **Expéditions après une restauration** (BX-R7, BX2-R1, BC07, BC11) : une copie ne connaît pas les bordereaux achetés après elle, même pour une commande encore impayée dans la copie et payée ensuite. **Toutes les commandes de la copie sont retenues** (`shipping_restore_holds`), quel que soit leur statut : aucun bordereau pour elles avant ta décision sous Face ID, après recherche dans Boxtal. Celles déjà expédiables passent « à vérifier » dès la restauration. Une copie antérieure aux expéditions reçoit la même retenue. Une commande absente de la copie et recréée par le rejeu de son paiement est retenue par le registre hors base (KV, BC12). Paiements, stock et historique se rapprochent normalement ; l’exercice ci-dessous affiche le nombre de commandes à rapprocher. Un simple redéploiement sur les mêmes D1 et KV ne rembobine rien.
- **Exercice mensuel** : STUDIO → Santé du site → Sauvegardes chiffrées → Télécharger (Face ID, noté dans l’historique), puis sur ton ordinateur `node scripts/restore-backup.mjs --backup <copie> --key <clé privée>` : la copie est déchiffrée et restaurée dans une base locale jetable, puis contrôlée. Testé de bout en bout dans la recette navigateur.
- **Exclus** : GitHub (aucune donnée client, même chiffrée) et R2 (demande un moyen de paiement).
- **Registre des bordereaux** (KV `BACKUPS`, clés `ledger/…`) : chaque achat de bordereau y est noté avant l’appel à Boxtal (identifiant, référence, instant ; aucune coordonnée). Il n’est ni copié ni rembobiné avec la base : c’est lui qui protège les achats après un Time Travel.
- Une panne de sauvegarde déclenche une alerte critique ; nouvel essai à l’heure suivante. Sans copie vérifiée depuis 36 h, l’écran Santé passe en alerte.

## Retour arrière Time Travel : protocole

Rédigé le 30 novembre à la demande de Work (second contre-audit Boxtal). **Jamais exécuté.** Les commandes Wrangler sont celles de la documentation de Cloudflare, à revérifier le jour venu. Chaque étape sur Cloudflare demande ton autorisation explicite, comme un déploiement.

**Ce que fait Time Travel** ([Cloudflare](https://developers.cloudflare.com/d1/reference/time-travel/)) :

- il remplace la base **en place**, annule les requêtes en cours, et remonte jusqu’à 7 jours sur l’offre gratuite ;
- il renvoie un repère qui permet d’annuler le retour arrière ;
- il ne passe pas par la restauration de SAYLESS : ni retenue des commandes, ni protection des e-mails.

**Ce qui revient à son état ancien.** Tout ce qui est dans la base :

- réglages : mode Boxtal, boutique ouverte, paiements ;
- sessions, appareils révoqués, codes de secours déjà utilisés ;
- protections contre les doublons, stock.

Stripe, Boxtal, Resend, le KV et les secrets ne sont pas rembobinés. Mettre Boxtal sur « Coupé » avant ne suffit pas : le point visé peut contenir `sandbox`.

**Reste protégé sans action de ta part** (testé en local, jamais sur Cloudflare) :

- **bordereaux** : le registre hors base retient toute commande dont un achat a été noté après le point visé, même recréée par le rejeu de son paiement (BC12) ;
- **abonnements Boxtal** : la liste de Boxtal fait foi ; un abonnement existant est repris, jamais recréé (BC10, BX2-R2) ;
- **paiements des commandes présentes dans la base** : rapprochés par les webhooks Stripe et la relève de chaque minute ;
- **paiement d'une commande absente** : l’alerte « Paiement sans commande connue » part, et rien n’est créé.

**Demande une action manuelle** :

- e-mails déjà envoyés (doublon possible au-delà de 23 h) ;
- stock des ventes absentes de la base ;
- accès (appareils, codes de secours, sessions) ;
- réglages.

Préfère la restauration d’une copie chiffrée quand elle suffit : elle applique ces protections d’elle-même.

### 1. Préparer, base encore actuelle

- Note le repère actuel, qui permet d’annuler : `npx.cmd wrangler d1 time-travel info sayless-test --json`. Garde-le hors de Git.
- Télécharge la dernière copie chiffrée : STUDIO › Santé › Sauvegardes.
- Note l’instant visé, en secondes Unix (`R`).
- Note dans STUDIO :
  - appareils actifs et révoqués, date des derniers codes de secours ;
  - réglages : boutique, paiements, Boxtal, finances, lien 1.0 ;
  - commandes payées et e-mails partis depuis `R`.
- Relève dans les tableaux de bord de Stripe (mode test) et du Sandbox Boxtal les paiements et envois depuis `R`.

### 2. Arrêter les effets hors de la base

C'est la maintenance hors de la base restaurée. Retire temporairement les secrets qui agissent à l’extérieur :

| Secret | Où | Effet du retrait |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | Worker `sayless-ops-test` et boutique `sayless-boutique-test` | Aucun nouveau paiement |
| `RESEND_API_KEY` | Worker | Aucun e-mail |
| `BOXTAL_SANDBOX_ACCESS_KEY`, `BOXTAL_SANDBOX_SECRET_KEY` | Worker et boutique | Aucun appel à Boxtal |

- Commandes : `npx.cmd wrangler secret delete <NOM> --env test -c ops/wrangler.toml` et `npx.cmd wrangler pages secret delete <NOM> --project-name sayless-boutique-test`. Chaque retrait crée une nouvelle version : c'est un déploiement.
- Les webhooks Stripe continuent d’arriver (secret de signature conservé). Ceux qui échouent sont relivrés par Stripe ou repris ensuite par la relève.
- Attends 2 minutes : les requêtes en cours se terminent et le KV se propage (60 s au plus).

### 3. Revenir en arrière

- `npx.cmd wrangler d1 time-travel restore sayless-test --timestamp=<R>`.
- Garde le repère « précédent » affiché : il permet d’annuler.

### 4. Contrôler la base, avant toute réouverture

1. **Migrations.** `npx.cmd wrangler d1 migrations list sayless-test --remote -c ops/wrangler.toml --env test`. Une migration postérieure à `R` réapparaît « à appliquer » : l’appliquer. Elles sont additives, et le Worker déployé attend leur schéma.
2. **E-mails.** Exécute, avec `R` à la place des trois `?`, la requête de la restauration des copies (`markRestoredEmails`, testée en local) :

   ```sql
   UPDATE outbox SET first_attempt_at = MIN(COALESCE(first_attempt_at, ?), ?),
     uncertain_since = COALESCE(uncertain_since, ?)
   WHERE channel = 'email' AND status IN ('pending', 'sending');
   ```

   Commande : `npx.cmd wrangler d1 execute sayless-test --remote -c ops/wrangler.toml --env test --command "<requête>"`. Effet : tout e-mail non confirmé est traité comme peut-être déjà parti. Dans les 23 h qui suivent `R`, il repart sous sa clé d’idempotence Resend (aucun doublon). Au-delà, il passe « à vérifier » au lieu de repartir.

### 5. Rapprocher dans STUDIO (Face ID)

- **Accès** :
  - « Déconnecter tous les appareils » ;
  - révoque de nouveau les appareils révoqués depuis `R` ;
  - régénère les codes de secours s’ils avaient servi ou changé.
- **Réglages** :
  - boutique, paiements, mode Boxtal, finances, lien 1.0 ;
  - CGV : republie la version en vigueur si elle date d’après `R`.
- **Paiements sans commande connue** (ventes faites après `R`) :
  - rembourse, ou traite la vente à la main ;
  - retire la pièce du stock (Stock › Ajuster) : le stock restauré ne connaît pas cette vente.

### 6. Rouvrir, sur ton accord explicite

1. **Clés Boxtal.** Remets-les avec la procédure habituelle (saisie masquée, jamais dans le chat). Puis tranche chaque bordereau « à vérifier » : cherche dans le Sandbox la référence notée affichée.
2. **Resend.** Remets la clé. Tranche ensuite chaque e-mail « à vérifier » d’après le journal de Resend : « déjà reçu » ou « renvoyer ».
3. **Stripe.** Remets la clé, puis vérifie l’écran Santé.

Un écart inexpliqué : annule le retour arrière avec le repère « précédent » de l'étape 3, puis reprends l’étape 1.

### Proposition pour une version suivante (non faite)

- Une variable `MAINTENANCE` lue par le Worker et la boutique.
- Elle couperait d’un coup paiements, e-mails et appels externes, sans retirer de secrets. La boutique resterait visible.
- Elle toucherait le périmètre de Work (affichage de la boutique) : à décider ensemble.

## Sources consultées le 24 novembre 2026

- [La Poste — envoyer un colis en Corse](https://www.laposte.fr/envoyer/envoi-colis-corse)
- [La Poste — tarifs Colissimo en ligne 2026](https://www.laposte.fr/colissimo-en-ligne/tarifs)
- [La Poste — principaux tarifs colis 2026](https://www.laposte.fr/professionnel/tarifs-postaux-colis)
- [Colissimo — conditions spécifiques professionnelles](https://www.colissimo.entreprise.laposte.fr/media/772/download)
- [La Poste — envoyer un colis à Monaco](https://www.laposte.fr/envoyer/envoi-colis-monaco)
- [La Poste — quels tarifs selon le poids (supplément Chronopost Corse)](https://www.laposte.fr/tarifs-envoyer-colis-selon-poids)
- [ShippyPro — tarifs 2026 des transporteurs en France](https://www.shippypro.com/blog/fr/envoyer-un-colis-prix-et-tarifs-2026-des-transporteurs-en-france)
- [CNIL — questions-réponses sur le référentiel gestion commerciale](https://cnil.fr/fr/questions-reponses-sur-les-referentiels-relatifs-la-gestion-des-activites-commerciales-et-des)
- [CNIL — recommandation sur la journalisation](https://www.cnil.fr/fr/node/9999)
- [DGCCRF — garanties légales](https://www.economie.gouv.fr/dgccrf/les-fiches-pratiques/les-garanties-legales-de-conformite-et-contre-les-vices-caches?lang=en)
- [economie.gouv.fr — garantie légale de conformité (30 mois après réparation)](https://www.economie.gouv.fr/particuliers/garantie-legale-conformite)
- [BOFiP — conservation des documents comptables (L123-22)](https://bofip.impots.gouv.fr/doctrine/pgp/2837-PGP)
- [Greffe du tribunal de commerce de Paris — documents à conserver (L110-4)](https://greffe-tc-paris.fr/procedure_sheet_download/documentsaconserverentreprises)
- [Cloudflare — limites de Workers KV](https://developers.cloudflare.com/kv/platform/limits)
