# Expéditions Boxtal — intégration Sandbox

**Préparé par Claude le 28 novembre 2026.** Tout est limité à l'environnement **Sandbox** de Boxtal : aucune clé de production, aucun achat réel, aucun frais, aucun déploiement fait par Claude, aucune modification de la boutique publique. Les tests simulent Boxtal ; la recette réelle sur le Sandbox reste à faire par le fondateur (section 9).

## 1. Ce qui est fait

| Demande | Où | État réel |
| --- | --- | --- |
| API Boxtal v3 | `backend/src/boxtal.mjs` | Client Sandbox uniquement : points relais, commandes d'expédition, bordereaux, suivi, abonnements aux webhooks. Testé contre un Boxtal simulé (23 scénarios). |
| Points relais de la boutique | `backend/src/shipping.mjs`, `GET /api/relay-points` | Raccordé à Boxtal (offre « point relais » de STUDIO). Le sélecteur en liste de la boutique de Work fonctionne sans changement. **La carte reste à intégrer par Work** (section 7). |
| Tarifs de livraison | STUDIO › Plus › Expéditions | Simulation par le devis Sandbox (API v1 : la v3 n'a pas de devis) ; marge face à 4,90 € et 8,50 €. Les prix payés par le client ne changent pas. |
| Bordereaux fictifs | STUDIO, détail d'une commande, et bordereau d'essai dans Expéditions | Sous Face ID ; un seul bordereau actif par commande. |
| Suivi des colis | Webhook signé `/webhooks/boxtal`, relève toutes les 10 min | Étapes « expédiée », « remise », « retournée » posées seules ; numéro et lien du transporteur. |
| Notifications | Discord, iPhone, e-mail client | Bordereau créé, prêt, refusé, à vérifier, annulé ; colis expédié, en relais, retiré ou livré, retourné, incident. E-mail « Ta commande est en route » avec le lien du transporteur. |
| Doubles achats | Base D1 | Bordereau réservé avant l'appel ; index unique ; réponse perdue jamais rachetée. |
| Erreurs et pannes | Partout | Refus, clés refusées, quota, panne, réponse incertaine : chacun a son traitement (section 4). |

## 2. Documentation de Boxtal utilisée

L'outil de lecture ne rend pas les pages du guide (application JavaScript) : les points « officiels » viennent des extraits indexés de developer.boxtal.com, relevés le 28 novembre 2026.

Officiel :

- Authentification v3 : application « API v3 » créée dans l'espace développeur, clé d'accès et clé secrète ; Basic (`base64(accès:secret)`) ou jeton porteur.
- Mode test : compte séparé sur l'environnement de test, adresse `https://api.boxtal.build/shipping` ; commandes fictives sans facturation.
- Bordereaux et suivi : abonnement aux événements (`DOCUMENT_CREATED` pour les documents) ; un abonnement ne reçoit que les événements des envois créés par la même application. L'en-tête `x-bxt-signature` porte un HMAC SHA-256 permettant de vérifier que l'appel vient de Boxtal.
- **Devis impossible en v3 pour l'instant** : Boxtal renvoie vers l'API v1 (XML, `GET /cotation`), officiellement dépréciée mais maintenue.
- API v1 : pour commander, le compte doit être configuré en paiement différé par prélèvement.

Relevé dans des clients open source de l'API (ErnadoO/boxtal, cguillerminet/boxtal-sdk) et le paquet `@boxtal/parcel-point-map` : non officiel, à confirmer par la recette.

- Chemins exacts : `POST /v3.1/shipping-order` (référence Boxtal dans `content.id`), `GET` et `DELETE /v3.1/shipping-order/{id}`, `/shipping-document`, `/tracking`, `/v3.1/subscription`, `/v3.2/parcel-point-by-shipping-offer`.
- Les clés de l'application v3 servent aussi au devis v1, en Basic.
- Juste après la commande, le bordereau et le suivi répondent `422` au lieu de « pas encore » : traité comme « pas encore ».
- Le secret du webhook n'est jamais renvoyé par Boxtal : il est gardé comme secret du Worker. Signature en hexadécimal du corps brut (le code accepte aussi la base64).
- 30 points au plus par recherche ; le code d'un point dépend du réseau, d'où la recherche par offre.
- Le Sandbox envoie des événements de suivi fictifs toutes les quelques minutes jusqu'à la livraison.
- Boxtal attend une réponse 2xx en 2 secondes et renvoie jusqu'à 10 fois en 24 heures.
- En v3 aussi, commander en production exigerait le prélèvement, avec un contact de facturation enregistré comme société : **à confirmer par Boxtal** (question posée par le fondateur sur le compte de particulier sans SIRET).

Codes d'offre relevés dans un devis du Sandbox d'une intégration publique : `CHRP-Chrono2ShopDirect` (« 2Shop Direct », dépôt en relais, livraison en relais) et `MONR-DomicileFrance` (Mondial Relay « Domicile France », dépôt en relais, livraison à domicile). Ce sont les réglages par défaut, modifiables dans STUDIO.

## 3. Fonctionnement

### Garde anti-production

- Le code ne connaît que le Sandbox (`api.boxtal.build`, `test.envoimoinscher.com`) : aucune adresse de production n'existe dans le dépôt.
- Boxtal est **coupé par défaut** (migration 0012). Le fondateur l'active dans STUDIO, sous Face ID, et seulement si les clés Sandbox sont saisies.
- `ENVIRONMENT=production` le refuse dans tous les cas.
- Une clé de production envoyée au Sandbox est refusée par Boxtal (401) : rien ne peut être acheté.

### Points relais

- La boutique appelle `GET /api/relay-points?postcode=…` (contrat inchangé). Le serveur demande à Boxtal les points qui acceptent l'offre « point relais », côté destinataire.
- Points hors zone (Corse, outre-mer) et points indisponibles écartés, comme avant.
- Recherche gardée 6 heures par offre, pays et code postal (aucune adresse de client). Un point n'est accepté au devis et au paiement que s'il a été renvoyé par Boxtal depuis moins de 24 heures : aucun appel à Boxtal au moment de payer.
- Boxtal injoignable : la dernière liste de moins de 24 heures est servie ; au-delà, `503 relay_unavailable` et la boutique désactive le relais, sans basculer seule vers le domicile.
- Identifiant d'un point : `bx.<offre>.<code Boxtal>`. L'offre choisie au moment de l'achat reste celle du bordereau, même si le réglage change ensuite.

### Bordereaux

États d'un bordereau (`shipping_labels`) :

| État | Sens | Suite |
| --- | --- | --- |
| `requesting` | Réservé en base, appel en cours | Réponse de Boxtal, ou « à vérifier » après 2 min |
| `uncertain` | Issue inconnue (réseau, délai, 5xx, réponse illisible) | Jamais racheté : webhook portant son identifiant, ou décision du fondateur |
| `created` | Commande d'expédition confirmée par Boxtal | Bordereau, suivi, annulation possible avant dépôt |
| `rejected` / `failed` | Refusé (données, clés, quota) ou jamais envoyé | Nouvelle demande possible |
| `cancel_requested` | Annulation envoyée, issue inconnue | Relue chez Boxtal (lecture seule) |
| `cancelled` | Annulé avant dépôt | Nouvelle demande possible |

- **Jamais deux achats :** la ligne est écrite avant l'appel ; un index unique n'autorise qu'un bordereau actif par commande, même avec deux appareils ou deux instances du Worker.
- **Identifiant externe** transmis à Boxtal : `SAYLESS-<commande>-<4 caractères>`. Boxtal le renvoie dans ses webhooks ; il sert aussi à retrouver l'envoi dans le tableau de bord Boxtal.
- **Réponse perdue :** le bordereau passe « à vérifier » (alerte critique). Si Boxtal envoie un webhook avec son identifiant, il est rattaché seul, sans second achat. Sinon le fondateur cherche l'identifiant dans le Sandbox, puis choisit dans STUDIO :
  - « Il existe chez Boxtal » avec la référence trouvée (vérifiée par une lecture chez Boxtal) ;
  - « Aucun envoi chez Boxtal » (un nouveau bordereau devient possible).
- **Annulation** (Face ID) : seulement avant le dépôt du colis.
- **PDF :** demandé à Boxtal à chaque ouverture (Face ID, entrée au journal) ; jamais stocké, car il contient l'adresse du client.
- **Bordereau d'essai** (écran Expéditions) : sans commande, de l'expéditeur vers lui-même, à domicile ou au premier point relais proche. Il permet de tester le Sandbox avant toute vente. Un seul essai actif à la fois.
- **Destinataire d'un point relais :** Stripe ne demande pas l'adresse du client pour un relais ; l'adresse du point sert d'adresse du destinataire. À confirmer en Sandbox.

### Suivi et notifications

| Statut Boxtal | Étapes de la commande | Notification (salon Discord) |
| --- | --- | --- |
| `ANNOUNCED` | — | — |
| `SHIPPED`, `IN_TRANSIT`, `OUT_FOR_DELIVERY` | expédiée | Colis expédié (#expéditions) ; e-mail client « en route » |
| `FAILED_ATTEMPT` | expédiée | Colis expédié, puis incident de transport (#expéditions) ; e-mail « en route » |
| `REACHED_DELIVERY_PICKUP_POINT` | expédiée | Disponible en point relais (#expéditions) ; e-mail « en route » s'il n'est pas déjà parti |
| `DELIVERED` | expédiée, remise | Retiré (point relais) ou livré (#expéditions) |
| `RETURNED` | expédiée, retournée | Colis retourné (#retours) |
| `EXCEPTION` | — | Incident de transport (#expéditions) |

Chaque étape n'est posée qu'une fois, et seulement pour une commande payée (« retournée » : quel que soit l'état). Les notifications de suivi n'avancent que dans un sens : un statut plus ancien reçu en retard n'en renvoie aucune.

- Bordereaux : créé, prêt à imprimer, annulé, retrouvé (#expéditions) ; refusé, à vérifier, deux bordereaux, clés refusées (#alertes).
- L'iPhone reçoit les mêmes notifications que Discord (appareils abonnés).
- L'e-mail client existant « Ta commande est en route » reçoit en plus la ligne « Suivre le colis : <lien du transporteur> ». Le lien n'est gardé que s'il est en https et vient d'un transporteur connu.
- `GET /api/order` (suivi client) renvoie en plus `tracking.url` (contrat v1.6, additif).
- Les webhooks sont la voie normale. La relève de secours lit 3 colis au plus toutes les 10 minutes.

## 4. Erreurs, pannes et réponses incertaines

| Cas | Lecture (points, bordereau, suivi) | Écriture (bordereau, annulation, abonnement) |
| --- | --- | --- |
| Réseau, délai, 5xx, 408, 409 | Passagère : relue plus tard | **Incertaine** : jamais renvoyée seule |
| 401, 403 | Clés refusées : alerte critique, rien n'est créé | Idem |
| 429 | Plus tard | Échec sûr : rien n'a été acheté |
| 4xx avec erreurs | Refus net | Refus net : code et champ affichés, jamais la valeur renvoyée par Boxtal |
| Limite de l'invocation atteinte | Requête jamais partie | Échec sûr, rien n'est parti |
| Réponse illisible | Passagère | Incertaine |

Les messages de Boxtal ne sont jamais relayés tels quels : seuls le statut, un code court et le nom du champ sont gardés.

Webhook reçu pendant une panne de la base : réponse 500, l'événement n'est pas marqué traité et Boxtal le renvoie. Au renvoi, chaque effet reste unique (étape, e-mail, notification) ; une notification manquée au premier passage est émise à ce moment-là (B23).

## 5. Données et secrets

- **Aucune donnée de client** dans les tables de Boxtal, le journal, Discord, l'iPhone ou les sauvegardes du cache. Les coordonnées restent chiffrées dans `order_contacts` et ne sont déchiffrées en mémoire que pour l'appel qui crée le bordereau.
- **Expéditeur :** saisi dans STUDIO, chiffré (`PII_KEY`). Pour le Sandbox, une adresse fictive suffit.
- **Secrets du Worker :**
  - `BOXTAL_SANDBOX_ACCESS_KEY` et `BOXTAL_SANDBOX_SECRET_KEY` : clés de l'application API v3 du compte Sandbox ;
  - `BOXTAL_WEBHOOK_SECRET` : créé sur le PC du fondateur par l'assistant, jamais affiché.
- **Boutique TEST (Pages) :** les deux clés Sandbox seulement, pour la recherche de points relais.
- Sauvegardes : `shipping_labels` et `boxtal_events` sont copiés ; `relay_points` et `relay_searches` (cache public) ne le sont pas.

## 6. Offre gratuite Cloudflare

| Invocation | Mesure (tests) | Limite |
| --- | --- | --- |
| Webhook Boxtal (colis expédié) | 10 requêtes D1 mesurées, 25 au plus vérifiées ; aucun appel externe | 50 et 50 |
| Recherche de points relais non gardée | 1 appel à Boxtal | 50 appels |
| Tâche de chaque minute | 1 requête de plus (bordereau « en cours » trop ancien), seulement avec les clés | 50 |
| Relève de secours (toutes les 10 min) | 3 colis au plus, chacun budgété (16 requêtes, 2 appels) | 50 et 50 |

Bundles après ajout (`check:cloudflare`, `check-free-plan`) : Worker et STUDIO 1 153 Kio, soit 224 Kio compressés (offre gratuite : 3 Mo compressés) ; fonctions de la boutique 160 Kio ; aucun `nodejs_compat`. Le temps de calcul hébergé (10 ms) n'est pas mesurable en local : à relever dans les métriques du Worker de test.

## 7. Carte des points relais dans la boutique : proposition pour Work

La boutique appartient à Work (`docs/OWNERSHIP.md`) : Claude n'a pas modifié `public/store/`. Le choix en liste existant marche déjà avec Boxtal. Pour la carte, chaque point peut désormais porter (contrat v1.6, additif, champs absents si inconnus) :

```json
{"position": {"lat": 48.8566, "lng": 2.3781}, "opening_days": [{"day": "MONDAY", "periods": [{"open": "10:00", "close": "19:00"}]}], "distance_m": 157}
```

Deux options, à trancher avec le fondateur :

- **A (conseillée) :** Work affiche ces points sur une carte de son choix, à côté de la liste accessible actuelle. Il ne faut ni jeton ni script de Boxtal. Il faut un fond de carte : OpenStreetMap avec attribution pour un usage léger, ou un fournisseur gratuit avec clé publique.
- **B :** composant carte officiel de Boxtal (`@boxtal/parcel-point-map`, iframe `maps.boxtal.com`). Il demande une application « composant carte » sur le compte Boxtal, un jeton servi par le backend, la ville en plus du code postal, et une CSP ouverte à `maps.boxtal.com`. Claude ajoutera la route du jeton si cette option est choisie.

À revoir avec Work dans les textes de la boutique : « Colissimo à domicile » (suivi client) et « Colissimo domicile » (libellé de `shipping_rates`), si Mondial Relay domicile est retenu.

## 8. Tests

`tests/backend/boxtal.test.mjs` (dans `npm run test:backend`, CI Linux et Windows) contient 23 scénarios contre un Boxtal simulé (`tests/backend/boxtal-sim.mjs`) :

| Tests | Ce qui est vérifié |
| --- | --- |
| B01 | Garde anti-production |
| B02, B03 | Points relais et cache ; devis et paiement ; Boxtal en panne |
| B04 | Bordereau exact sous Face ID, aucune donnée client stockée |
| B05 | Quatre demandes simultanées, un seul achat |
| B06 à B08 | Réponses perdues, webhook de rattrapage, décision du fondateur, Worker arrêté pendant l'appel |
| B09 | Refus 422, 401 et 429 |
| B10 | Signature du webhook (formats, faux, modifié, absent, renvoi) |
| B11, B12 | Suivi par webhooks et par relève, e-mail client, étapes uniques |
| B13 | Annulation, y compris d'issue inconnue |
| B14 | PDF jamais stocké |
| B15 | Devis v1 et marges |
| B16 | Abonnements sans doublon |
| B17 | Budget gratuit |
| B18 | Migration 0012 sur base peuplée ; sauvegarde |
| B19 | Réglages chiffrés |
| B20 | Livraison à domicile |
| B21 | Requête jamais partie, confirmation en retard |
| B22 | Bordereau d'essai |
| B23 | Webhook trop grand, illisible, ou reçu pendant une panne : renvoi appliqué une seule fois |

Recette navigateur de STUDIO (`tests/browser/studio_e2e.py`, Chrome) : bordereau « à vérifier » tranché sous Face ID, bordereau créé avec suivi, écran Expéditions. Aucune erreur, aucune violation CSP.

## 9. Procédure du fondateur (PowerShell, puis STUDIO)

Copie chaque bloc en entier. Ordre : **A**, puis la vérification de Work et ta décision, puis **C**, **D** et STUDIO. **E** n'est utile que lorsque la boutique TEST existe.

**Bloc A : vérifier la version dans une copie neuve, sans rien déployer** (environ 30 minutes). C'est le bloc A de `docs/NOTIFICATIONS-PUSH.md` (section 10) ; colle le SHA indiqué dans le message de livraison.

**Bloc C : mettre à jour TEST.** C'est le bloc C de `docs/NOTIFICATIONS-PUSH.md` (section 10), seulement après le contre-audit de Work et ta décision.

- La migration 0012 n'ajoute que des tables et des réglages ; un point de restauration de la base est noté avant.
- Boxtal reste coupé après la mise à jour.

**Bloc D : identifiants Boxtal Sandbox sur le Worker TEST** (après le bloc C)

- Wrangler demande chaque clé sans l'afficher : colle celles de l'application API v3 du compte **Sandbox**, jamais celles de production.
- Chaque secret enregistré publie aussitôt une nouvelle version du Worker TEST, avec le même code.

```powershell
& {
  $ErrorActionPreference = 'Stop'
  Set-Location "$env:USERPROFILE\sayless-test"
  foreach ($nom in 'BOXTAL_SANDBOX_ACCESS_KEY', 'BOXTAL_SANDBOX_SECRET_KEY') {
    node scripts/test-env.mjs secret $nom
    if ($LASTEXITCODE -ne 0) { throw "Secret non enregistre : $nom" }
  }
  node scripts/test-env.mjs boxtal-webhook
  if ($LASTEXITCODE -ne 0) { throw 'Secret du webhook Boxtal non enregistre' }
  node scripts/test-env.mjs etat
  if ($LASTEXITCODE -ne 0) { throw 'Environnement TEST non operationnel' }
}
```

**Dans STUDIO, ensuite** (Plus › Expéditions) :

1. Connexion au Sandbox : « Vérifier ». Attendu : « clés acceptées ». Sinon, ressaisis les clés avec le bloc D.
2. Expéditeur : saisis une adresse (fictive pour le Sandbox), puis « Enregistrer avec Face ID ».
3. Offres et colis : garde les codes ou corrige-les, règle le poids après pesée, puis « Enregistrer avec Face ID ».
4. Boxtal : « Sandbox » (Face ID).
5. Suivi automatique : « Activer » (Face ID).
6. Simulation des tarifs : un code postal et une ville, puis « Simuler ». Les marges s'affichent face à 4,90 € et 8,50 €.
7. Bordereau d'essai : « Essai domicile », puis « Afficher le bordereau » (PDF fictif). Le suivi fictif du Sandbox arrive en quelques minutes ; « Actualiser » le relit aussitôt.
8. Après un achat TEST, ouvre la commande et touche « Générer le bordereau Sandbox ».

**Bloc E : clés Sandbox pour la boutique TEST (Pages), seulement quand elle existe**

- Elles servent à la recherche de points relais.
- Elles sont prises en compte au plus tard au déploiement suivant de la boutique TEST, préparé par Work.

```powershell
& {
  $ErrorActionPreference = 'Stop'
  Set-Location "$env:USERPROFILE\sayless-test"
  $liste = (npx.cmd wrangler pages project list 2>&1 | Out-String)
  if ($liste -notmatch 'sayless-boutique-test') { Write-Host 'Boutique TEST pas encore creee : rien a faire pour le moment.' -ForegroundColor Yellow; return }
  foreach ($nom in 'BOXTAL_SANDBOX_ACCESS_KEY', 'BOXTAL_SANDBOX_SECRET_KEY') {
    npx.cmd wrangler pages secret put $nom --project-name sayless-boutique-test
    if ($LASTEXITCODE -ne 0) { throw "Secret non enregistre cote boutique : $nom" }
  }
  Write-Host 'Cles Sandbox enregistrees pour la boutique TEST.' -ForegroundColor Green
}
```

**Retour arrière :** dans STUDIO, Expéditions › « Coupé » arrête tout appel à Boxtal sans rien effacer. Les retours arrière du code et de la base sont ceux de `docs/NOTIFICATIONS-PUSH.md`, section 10.

## 10. Décisions du fondateur et blocages

- **Compte de particulier sans SIRET :** le guide officiel de l'API v1 exige le paiement différé par prélèvement pour commander ; une intégration publique indique la même exigence en v3, avec un contact de facturation enregistré comme société. Réponse de Boxtal attendue ; c'est bloquant pour la production, pas pour le Sandbox.
- **Frais d'API :** un comparatif tiers (tarifs vérifiés le 23 octobre 2026) décrit Boxtal sans abonnement, chaque envoi étant payé, et mentionne l'API v3 et la carte. Ce n'est pas une source de Boxtal : la réponse à ta question fera foi.
- **Prix de livraison :** dans le devis Sandbox d'une intégration publique (colis de 0,5 kg, Paris → Lyon), Chrono 2Shop Direct coûte 5,40 € TTC (client : 4,90 €) et Mondial Relay Domicile France 8,66 € TTC (client : 8,50 €). Le devis du Sandbox sur ton compte, avec le vrai poids, tranchera. D'autres offres de ce devis étaient moins chères (Mondial Relay C.pourToi en relais, Chrono 2ShopDirect Retour à domicile).
- **Poids et dimensions** d'un hoodie emballé : valeurs par défaut de 1 kg et 35 × 28 × 6 cm, à confirmer après pesée.
- **Carte de la boutique :** option A ou B (section 7), à réaliser par Work.
- **Expéditeur en production :** adresse réelle imprimée sur les bordereaux (ou point de dépôt) ; à décider avant la production.
- **Production :** non prévue dans cette version. Elle demandera une nouvelle livraison, un contre-audit et ta validation.

## 11. Pas encore vérifié

- Le vrai Sandbox : authentification Basic, forme réelle des réponses, codes d'offre de ton compte, recherche par offre avec le code postal seul (sans ville), destinataire relais à l'adresse du point, format de `x-bxt-signature`, devis v1 avec les clés de l'application v3.
- Les secrets côté boutique TEST (Pages) et la recherche de points relais depuis la boutique hébergée.
- Le temps de calcul hébergé et les quotas réels.
- L'impression d'un bordereau réel et un dépôt chez un transporteur (exclus : Sandbox seulement).
