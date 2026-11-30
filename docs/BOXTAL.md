# Expéditions Boxtal — intégration Sandbox

**Préparé par Claude le 28 novembre 2026, corrigé le 29 novembre** après le contre-audit de Work (BX-R1 à BX-R7 : [`CORRECTIONS-BOXTAL-CLAUDE.md`](CORRECTIONS-BOXTAL-CLAUDE.md)), **puis le 30 novembre** après son second contre-audit (BX2-R1, BX2-R2 et réserves : [`CORRECTIONS-BOXTAL-2-CLAUDE.md`](CORRECTIONS-BOXTAL-2-CLAUDE.md)). Tout est limité à l'environnement **Sandbox** de Boxtal : aucune clé de production, aucun achat réel, aucun frais, aucun déploiement fait par Claude, aucune modification de la boutique publique. Les tests simulent Boxtal ; la recette réelle sur le Sandbox reste à faire par le fondateur (section 9).

## 1. Ce qui est fait

| Demande | Où | État réel |
| --- | --- | --- |
| API Boxtal v3 | `backend/src/boxtal.mjs` | Client Sandbox uniquement : points relais, commandes d'expédition, bordereaux, suivi, abonnements aux webhooks. Testé contre un Boxtal simulé : 23 scénarios B, 14 scénarios de correction BC, 22 contrôles indépendants de Work (deux contre-audits). |
| Points relais de la boutique | `backend/src/shipping.mjs`, `GET /api/relay-points` | Raccordé à Boxtal (offre « point relais » de STUDIO). Le sélecteur en liste de la boutique de Work fonctionne sans changement. **La carte reste à intégrer par Work** (section 7). |
| Tarifs de livraison | STUDIO › Plus › Expéditions | Simulation par le devis Sandbox (API v1 : la v3 n'a pas de devis) ; marge face à 4,90 € et 8,50 €. Les prix payés par le client ne changent pas. |
| Bordereaux fictifs | STUDIO, détail d'une commande, et bordereau d'essai dans Expéditions | Sous Face ID ; un seul bordereau actif par commande. |
| Suivi des colis | Webhook signé `/webhooks/boxtal`, relève toutes les 10 min | Étapes « expédiée », « remise », « retournée » posées seules ; numéro et lien du transporteur. Le suivi ne recule jamais (section 3). |
| Notifications | Discord, iPhone, e-mail client | Bordereau créé, prêt, refusé, à vérifier, annulé ; colis expédié, en relais, retiré ou livré, retourné, incident. Écrites avec la transition, dans le même lot D1. E-mail « Ta commande est en route » avec le lien du transporteur. |
| Doubles achats | Base D1 et registre KV | Bordereau réservé avant l'appel ; index unique ; réponse perdue jamais rachetée ; après la restauration d'une copie, aucune commande de la copie (payée ou non) ne reçoit de bordereau avant ta décision ; achat noté hors base avant l'appel, contre un retour arrière (Time Travel). |
| Erreurs et pannes | Partout | Refus, clés refusées, quota, panne, réponse incertaine : chacun a son traitement (section 4). |

## 2. Documentation de Boxtal utilisée

Le 28 novembre, l'outil de Claude ne rendait pas les pages du guide (application JavaScript) : seuls des extraits indexés et des clients open source avaient été lus. **Le 29 novembre, Work a lu directement les documents officiels** (réponses publiques du CMS du site développeur, sans connexion ni secret ; inventaire et empreintes dans `docs/qa/boxtal-review/official-contract-observations.json`). Ce qui suit distingue ce qui est établi par ces sources de ce qui reste à vérifier.

**Établi par les sources officielles :**

- Authentification v3 : application « API v3 » de l'espace développeur, clé d'accès et clé secrète, distinctes en test et en production ; Basic (`base64(accès:secret)`) ou jeton porteur. Le schéma OpenAPI déclare le porteur, le guide autorise explicitement Basic.
- Mode test : environnement séparé, `https://api.boxtal.build` ; commandes fictives sans facturation.
- Routes v3.1 `shipping-order` (référence dans `content.id`), documents, suivi, abonnements, catégories de contenu, et v3.2 `parcel-point-by-shipping-offer` : conformes au schéma officiel.
- Offres `CHRP-Chrono2ShopDirect` et `MONR-DomicileFrance` présentes dans la liste officielle. **Chrono2ShopDirect y est réservé aux expéditeurs professionnels** : ton éligibilité reste à confirmer, la présence d'une clé ne suffit pas.
- **Devis impossible en v3** : le guide renvoie toujours vers l'API v1 (XML, `GET /cotation`).
- Webhooks : HMAC SHA-256 du corps JSON brut, en-tête `x-bxt-signature` ; abonnements limités aux envois de la même application ; réponse attendue en 2 secondes et réessais sur 24 heures.
- États d'un abonnement : `ACTIVE`, `INACTIVE`, `SUSPENDED`. `trackingDateTime` n'est pas obligatoire dans le schéma.
- API v1 : pour commander, le compte doit être configuré en paiement différé par prélèvement.

**Pas établi, à vérifier par la recette Sandbox :**

- Les clés de l'application v3 acceptées par le devis v1 : **hypothèse**. Le code les réutilise en Basic, sauf si des secrets v1 dédiés sont saisis (`BOXTAL_SANDBOX_V1_ACCESS_KEY`, `BOXTAL_SANDBOX_V1_SECRET_KEY`) ; la simulation indique les clés utilisées. Jamais de clé de production pour contourner un refus.
- L'encodage exact de la signature : hexadécimal d'après des clients open source (le code accepte aussi la base64).
- `422` renvoyé par le bordereau et le suivi juste après la commande (traité comme « pas encore »), 30 points au plus par recherche, événements fictifs du Sandbox jusqu'à la livraison : relevés dans des clients open source.
- Le champ `status=UNAVAILABLE` d'un point relais, utilisé par le simulateur, n'est pas décrit dans le schéma officiel : les fermetures réelles restent à observer.
- Écarts internes du schéma (`country` requis mais `countryIsoCode` décrit, `Shipment.content` requis sans propriété) : une réponse Sandbox de référence tranchera.
- En production, le prélèvement et un contact de facturation enregistré comme société : **à confirmer par Boxtal** (question posée par le fondateur sur le compte de particulier sans SIRET).
- Une recherche fiable d'un envoi par identifiant externe : non documentée ; le rapprochement après restauration se fait dans le tableau de bord du Sandbox.

`CHRP-Chrono2ShopDirect` (dépôt et livraison en relais) et `MONR-DomicileFrance` (Mondial Relay, livraison à domicile) sont les réglages par défaut, modifiables dans STUDIO.

## 3. Fonctionnement

### Garde anti-production et environnements

- Le code ne connaît que le Sandbox (`api.boxtal.build`, `test.envoimoinscher.com`) : aucune adresse de production n'existe dans le dépôt.
- Boxtal est **coupé par défaut** (migration 0012). Le fondateur l'active dans STUDIO, sous Face ID, et seulement si les clés Sandbox sont saisies.
- Environnements autorisés : `staging` (Worker et boutique de TEST), `test` (bancs), `local`. `production` et toute autre valeur sont refusés : aucun client Boxtal, aucune étape Boxtal dans la tâche planifiée, et le webhook répond 403 **avant de lire le corps et avant toute écriture**, même pour un événement bien signé.
- **`ENVIRONMENT` absent, vide ou nul : refusé par défaut** aux entrées déployées (boutique, Worker, tâche planifiée), où il vaut `undeclared` ; l'écran Santé l'indique (BC13). Les bancs déclarent `test` ; un client construit directement par un banc ou un script garde le régime local.
- Une future configuration de production devra déclarer `ENVIRONMENT=production`.
- Une clé de production envoyée au Sandbox est refusée par Boxtal (401) : rien ne peut être acheté.

### « Coupé » : ce qui reste permis

Vérifié par le serveur pour chaque route, pas seulement par les boutons masqués (BC01) :

- **refusé** (`409 shipping_off`, aucun appel) : bordereau d'une commande ou d'essai, annulation, PDF, « Actualiser », décision « il existe chez Boxtal », abonnements, simulation des tarifs ; relève planifiée suspendue ; points relais de la boutique indisponibles ;
- **permis** : « Vérifier la connexion » (seule lecture chez Boxtal, demandée par toi) ; décision « aucun envoi » (locale) ; balayage local des bordereaux restés « en cours » ;
- **appliqué** : webhook d'un colis déjà créé (information reçue, aucun appel).

### Points relais

- La boutique appelle `GET /api/relay-points?postcode=…` (contrat inchangé). Le serveur demande à Boxtal les points qui acceptent l'offre « point relais », côté destinataire.
- Points hors zone (Corse, outre-mer) et points indisponibles écartés, comme avant.
- Recherche gardée 6 heures par offre, pays et code postal (aucune adresse de client). Un point n'est accepté au devis et au paiement que s'il a été renvoyé par Boxtal depuis moins de 24 heures : aucun appel à Boxtal au moment de payer.
- Boxtal injoignable : la dernière liste de moins de 24 heures est servie ; au-delà, `503 relay_unavailable` et la boutique désactive le relais, sans basculer seule vers le domicile.
- Identifiant d'un point : `bx.<offre>.<code Boxtal>`. L'offre choisie au moment de l'achat reste celle du bordereau, même si le réglage change ensuite.
- Le contrôle au paiement est une **fraîcheur de cache** (point vu depuis moins de 24 h), pas une interrogation du transporteur à cet instant. Un point fermé ensuite est refusé par Boxtal à la création du bordereau : le refus s'affiche dans STUDIO et aucun autre point n'est choisi à ta place. Le comportement réel d'un point fermé reste à observer en Sandbox.

### Bordereaux

États d'un bordereau (`shipping_labels`) :

| État | Sens | Suite |
| --- | --- | --- |
| `requesting` | Réservé en base, appel en cours | Réponse de Boxtal, ou « à vérifier » après 2 min |
| `uncertain` | Issue inconnue (réseau, délai, 5xx, réponse illisible, redirection), commande restaurée depuis une copie (`restored_backup`) ou achat noté hors base que la base ne connaît pas (`ledger_mismatch`) | Jamais racheté : webhook portant son identifiant, ou décision du fondateur |
| `created` | Commande d'expédition confirmée par Boxtal | Bordereau, suivi, annulation possible avant dépôt |
| `rejected` / `failed` | Refusé (données, clés, quota) ou jamais envoyé | Nouvelle demande possible |
| `cancel_requested` | Annulation envoyée, issue inconnue | Relue chez Boxtal (lecture seule) |
| `cancelled` | Annulé avant dépôt | Nouvelle demande possible |

- **Jamais deux achats :** la ligne est écrite avant l'appel ; un index unique n'autorise qu'un bordereau actif par commande, même avec deux appareils ou deux instances du Worker.
- **Identifiant externe** transmis à Boxtal : `SAYLESS-<commande>-<4 caractères>`. Boxtal le renvoie dans ses webhooks ; il sert aussi à retrouver l'envoi dans le tableau de bord Boxtal.
- **Réponse perdue :** le bordereau passe « à vérifier » (alerte critique). Si Boxtal envoie un webhook avec son identifiant, il est rattaché seul, sans second achat. Sinon le fondateur cherche l'identifiant dans le Sandbox, puis choisit dans STUDIO :
  - « Il existe chez Boxtal » avec la référence trouvée (vérifiée par une lecture chez Boxtal) ;
  - « Aucun envoi chez Boxtal » (un nouveau bordereau devient possible).
- **Transitions atomiques :** chaque changement d'état d'un bordereau est écrit avec toutes ses suites dans un seul lot D1 : journal, ligne d'expédition, étapes de la commande, e-mail et notifications Discord et iPhone. Une panne n'écrit rien ; le renvoi (webhook, relève, balayage, nouvel essai) rejoue l'ensemble, sans doublon.
- **Restauration d'une copie** (BX-R7, BX2-R1) : une copie ne connaît pas les bordereaux achetés après elle, même pour une commande impayée dans la copie et payée ensuite. **Chaque commande de la copie est retenue** (`shipping_restore_holds`), quel que soit son statut ; la base refuse la réservation d'un bordereau tant que la retenue est en attente. Une demande pour elle donne un bordereau « à vérifier » (`restored_backup`), sans appel à Boxtal ; celles déjà expédiables le reçoivent dès la restauration. Ta décision sous Face ID lève la retenue dans le même lot. Une nouvelle restauration remet les retenues en attente ; une commande créée ensuite n'est jamais retenue ; une copie antérieure aux expéditions reçoit la même retenue (table créée par la restauration, même définition que 0014). Paiements, stock et historique se rapprochent normalement. L'exercice `scripts/restore-backup.mjs` affiche le nombre de commandes à rapprocher.
- **Registre hors base** (KV `BACKUPS`) : chaque achat est noté **avant** l'appel à Boxtal, sous `ledger/label/<commande>` et `ledger/sale/<session Stripe>` (identifiant, référence, instant ; aucune coordonnée, aucun lien de suivi). Une tentative notée que la base ne connaît pas (Time Travel, base remplacée, commande absente d'une copie puis recréée par le rejeu de son paiement) donne un bordereau « à vérifier » (`ledger_mismatch`) avec la référence notée, à chercher dans Boxtal ; ta décision met le registre à jour. KV illisible : aucune demande ; écriture refusée : rien n'est envoyé ; liaison absente hors des bancs : refus et alerte dans Santé (BC12).
- **Annulation** (Face ID) : seulement avant le dépôt du colis (aucun statut de transport autre que « annoncé », état non final), vérifié aussi par la base au moment d'écrire.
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

Chaque étape n'est posée qu'une fois, et seulement pour une commande payée (« retournée » : quel que soit l'état).

**Ordre des statuts** (le suivi ne recule jamais, même avec deux événements simultanés ou une lecture ancienne ; écriture gardée par une version de la ligne) :

- dates du transporteur différentes : la plus récente l'emporte ;
- date absente ou égale : rang de progression (annoncé < déposé < en transit ou incident < en livraison ou tentative manquée < en relais < livré ou retourné) ; un rang inférieur ne remplace jamais le statut retenu ;
- tentative manquée puis remise en livraison : appliquée ;
- après « livré » ou « retourné » : plus rien ne change. Un retour signalé après une livraison n'est pas appliqué ; le retour d'un client livré passe par le parcours des retours ;
- un ancien « en route » reçu après la livraison ne pose aucune étape et n'envoie aucun e-mail.

**Incidents** (`FAILED_ATTEMPT`, `EXCEPTION`) : une alerte par incident. Le même incident relu (webhook, relèves), daté ou non, n'en crée pas d'autre. Est nouveau : un incident après une reprise, un autre type d'incident, le même daté strictement plus tard, ou un incident signalé après la livraison (alerte seule, rien ne change).

- Bordereaux : créé, prêt à imprimer, annulé, retrouvé (#expéditions) ; refusé, à vérifier, deux bordereaux, clés refusées (#alertes).
- L'iPhone reçoit les mêmes notifications que Discord (appareils abonnés).
- L'e-mail client existant « Ta commande est en route » reçoit en plus la ligne « Suivre le colis : <lien du transporteur> ». Le lien n'est gardé que s'il est en https et vient d'un transporteur connu.
- `GET /api/order` (suivi client) renvoie en plus `tracking.url` (contrat v1.6, additif).
- Les webhooks sont la voie normale. La relève de secours lit 3 colis au plus toutes les 10 minutes.

### Abonnements aux webhooks

« Activer » (Face ID) crée au plus **un abonnement actif** par application, type d'événement (`DOCUMENT_CREATED`, `TRACKING_CHANGED`) et adresse, même avec deux appareils, des appels lents ou des réponses perdues. Aucune idempotence de Boxtal n'est supposée, ni une liste de Boxtal toujours à jour (BX2-R2) :

- une seule instance agit à la fois : bail de 60 s en base, compté depuis le début de l'invocation, pris en comparant l'échéance à une heure relue ;
- **tentative enregistrée** juste avant l'appel par une écriture conditionnelle vérifiée (heure relue) : sans elle, aucun appel ; tant qu'elle n'a pas d'issue, aucun autre appareil ne crée rien, même après l'expiration du bail ;
- résultat écrit sur l'identifiant de la tentative ; s'il n'est pas écrit, la ligne est relue (problème « en double » signalé, jamais un faux succès) ;
- issue inconnue : « création incertaine », jamais reprise seule. Boxtal est relu à chaque essai et un abonnement apparu est repris. Après 10 minutes (un appel dure 8 s au plus), STUDIO propose « Confirmer l'absence » : ta confirmation, sous Face ID et journalisée, autorise une seule nouvelle tentative ;
- seul `ACTIVE` compte. `SUSPENDED`, doublons chez Boxtal ou secret du Worker changé depuis la création : échec explicite dans STUDIO et dans la santé du site, jamais un abonnement de plus ;
- secret : seule son empreinte est gardée, notée à la création ou prouvée par le premier webhook signé reçu. Un abonnement retrouvé chez Boxtal sans réponse est actif, mais « secret à confirmer par le premier webhook reçu ».

## 4. Erreurs, pannes et réponses incertaines

| Cas | Lecture (points, bordereau, suivi) | Écriture (bordereau, annulation, abonnement) |
| --- | --- | --- |
| Réseau, délai, 5xx, 408, 409 | Passagère : relue plus tard | **Incertaine** : jamais renvoyée seule |
| 401, 403 | Clés refusées : alerte critique, rien n'est créé | Idem |
| 429 | Plus tard | Échec sûr : rien n'a été acheté |
| 4xx avec erreurs | Refus net | Refus net : code et champ affichés, jamais la valeur renvoyée par Boxtal |
| Limite de l'invocation atteinte | Requête jamais partie | Échec sûr, rien n'est parti |
| Réponse illisible, redirection, réponse de plus de 512 Kio | Passagère | Incertaine |

Les messages de Boxtal ne sont jamais relayés tels quels : seuls le statut, un code court et le nom du champ sont gardés. Les redirections ne sont jamais suivies ; les corps sont lus par morceaux et bornés (webhook 64 Kio, taille annoncée refusée d'abord ; réponses 512 Kio).

Webhook reçu pendant une panne de la base : réponse 500, l'événement n'est pas marqué traité et Boxtal le renvoie. Une transition et ses notifications étant écrites ensemble, le renvoi les applique ensemble, une seule fois (B23, BX-R2a, BX-R2b, BC02).

**Devis** : une offre est écartée (et comptée comme telle dans la simulation) si sa devise n'est pas explicitement l'euro, si un montant manque, est vide, négatif ou mal écrit, ou si le HT dépasse le TTC. Aucune marge n'est calculée pour elle. Montants lus exactement en centimes.

## 5. Données et secrets

- **Aucune coordonnée** (nom, e-mail, téléphone, adresse) dans les tables de Boxtal, le journal, le registre KV, Discord, l'iPhone ou le cache des points relais. Les coordonnées restent chiffrées dans `order_contacts` et ne sont déchiffrées en mémoire que pour l'appel qui crée le bordereau. **Exception, corrigée le 30 novembre :** les numéros et liens de suivi du transporteur, liés à la commande (voir ci-dessous), sont dans `shipping_labels`, dans le journal des étapes et dans les copies chiffrées.
- **Expéditeur :** saisi dans STUDIO, chiffré (`PII_KEY`). Pour le Sandbox, une adresse fictive suffit.
- **Secrets du Worker :**
  - `BOXTAL_SANDBOX_ACCESS_KEY` et `BOXTAL_SANDBOX_SECRET_KEY` : clés de l'application API v3 du compte Sandbox ;
  - `BOXTAL_SANDBOX_V1_ACCESS_KEY` et `BOXTAL_SANDBOX_V1_SECRET_KEY` (facultatifs) : seulement si le devis v1 refuse les clés v3 ;
  - `BOXTAL_WEBHOOK_SECRET` : créé sur le PC du fondateur par l'assistant, jamais affiché.
- **Boutique TEST (Pages) :** les deux clés Sandbox seulement, pour la recherche de points relais.
- **Abonnements** (`boxtal_subscriptions`) : empreintes seulement (application dérivée de la clé d'accès, secret du webhook en HMAC), jamais une clé ni le secret.
- Sauvegardes : `shipping_labels`, `boxtal_events` et `boxtal_subscriptions` sont copiés ; `relay_points` et `relay_searches` (cache public) ne le sont pas.
- **Liens de suivi du transporteur** : ils ne sont pas anonymes (l'exemple officiel de Mondial Relay contient le numéro et un code postal). Ce sont des données liées à la commande : visibles dans STUDIO après connexion et par le client (référence et e-mail), jamais envoyées à Discord ni à l'iPhone. Leur effacement au terme de conservation des coordonnées toucherait le journal des étapes de commande, aujourd'hui inaltérable : **décision à prendre, rien n'est effacé pour l'instant.** Proposition (30 novembre) : lien gardé jusqu'à 90 jours après la livraison puis effacé de `shipping_labels` par la purge planifiée (qui le réefface après une restauration) ; journal limité désormais au transporteur et au numéro (5 ans, proposition de conservation existante), ce qui demande ton accord (format du journal, assertion de B11).

## 6. Offre gratuite Cloudflare

| Invocation | Mesure (tests) | Limite |
| --- | --- | --- |
| Webhook Boxtal (colis expédié) | 7 requêtes D1 mesurées (B17), 25 au plus vérifiées ; aucun appel externe | 50 et 50 |
| Recherche de points relais non gardée | 1 appel à Boxtal | 50 appels |
| Tâche de chaque minute | 1 requête de plus (bordereau « en cours » trop ancien), seulement avec les clés | 50 |
| Relève de secours (toutes les 10 min) | 3 colis au plus, chacun budgété (16 requêtes, 2 appels) | 50 et 50 |
| Demande de bordereau (registre hors base) | 2 lectures et 2 écritures KV ; une décision : 2 écritures | KV gratuit : 100 000 lectures et 1 000 écritures par jour, une écriture par seconde sur une même clé ([Cloudflare](https://developers.cloudflare.com/kv/platform/limits)) |

Bundles (`check:cloudflare`, `check-free-plan`, 29 novembre) : Worker et STUDIO 1 172 Kio (229 Kio compressés, pour information) ; fonctions de la boutique 162 Kio ; aucun `nodejs_compat`. Depuis le 4 septembre 2026, Cloudflare ne contrôle plus que la taille non compressée, 64 Mio sur toutes les offres ; la limite de 3 Mo compressés n'existe plus ([Cloudflare](https://developers.cloudflare.com/changelog/post/2026-09-04-increased-worker-size-limit/)). Le temps de calcul hébergé (10 ms) n'est pas mesurable en local : à relever dans les métriques du Worker de test.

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

`tests/backend/boxtal-corrections.test.mjs` (dans `test:backend`) ajoute les cas de correction du 29 novembre :

| Tests | Ce qui est vérifié |
| --- | --- |
| BC01 | « Coupé » route par route ; production et environnement inconnu refusés |
| BC02 | Notifications écrites avec la transition (création, balayage, rattachement) après une panne |
| BC03 | Ordre du suivi : dates égales ou absentes, tentative manquée, retour après livraison, événements simultanés, lecture ancienne |
| BC04 | Incidents : relus sans nouvelle alerte ; nouveaux après reprise, plus récents, après livraison |
| BC05 | Abonnements : réponse perdue avec ou sans création, bail, secret changé, remplacé, doublons, preuve par webhook |
| BC06 | Devis stricts ; tarifs client inchangés |
| BC07 | Restauration d'une copie ancienne et décisions du fondateur |
| BC08 | Webhook et client bornés, redirection |
| BC09 | Migration 0013 sur base 0012 peuplée, vrai Wrangler local |

`tests/backend/boxtal-second-corrections.test.mjs` (dans `test:backend`) ajoute les cas du 30 novembre :

| Tests | Ce qui est vérifié |
| --- | --- |
| BC10 | Abonnements : appel en cours vu par un autre appareil, bail expiré pendant l'appel, réponse perdue avec liste en retard, confirmation trop tôt ignorée, reprise de l'abonnement apparu |
| BC11 | Restauration : commande impayée dans la copie puis payée et rejouée, décisions « existe » et « aucun envoi », nouvelle restauration, commande nouvelle libre, copie antérieure à 0012 (table identique à celle de 0014, migration extraite en LF comme en CRLF), copie sans commande inchangée |
| BC12 | Registre hors base : retour arrière sans la barrière, commande absente de la copie recréée par le rejeu (lien 1.0), KV illisible, refusé ou absent hors des bancs |
| BC13 | `ENVIRONMENT` absent : webhook, STUDIO, tâche planifiée et boutique refusés |
| BC14 | Migration 0014 sur base 0013 peuplée, collision annulée, vrai Wrangler local (quatorze migrations) |

BC05 (étape 4) a été adapté au protocole de tentative : il attendait une recréation automatique après le bail, ce que BX2-R2 interdit ; il vérifie désormais la quarantaine et ta confirmation ([détail](CORRECTIONS-BOXTAL-2-CLAUDE.md#4-bx2-r2--tentative-dabonnement-enregistrée)).

Les seize contrôles du premier contre-audit de Work (`tests/review/boxtal-integrity`, `-migrations`, `-open-issues` : BX-A1 à BX-A6, BX-R1 à BX-R7) tournent par `npm run test:review:boxtal` ; les six du second (`tests/review/boxtal-second-*` : BX2-A1 à BX2-A4, BX2-R1, BX2-R2) par `npm run test:review:boxtal2`. Les deux en CI Linux et Windows et dans le bloc A.

Recette navigateur de STUDIO (`tests/browser/studio_e2e.py`, Chrome) : bordereau « à vérifier » tranché sous Face ID, bordereau créé avec suivi, écran Expéditions. Aucune erreur, aucune violation CSP.

## 9. Procédure du fondateur (PowerShell, puis STUDIO)

Copie chaque bloc en entier. Ordre : **A**, puis la vérification de Work et ta décision, puis **C**, **D** et STUDIO. **E** n'est utile que lorsque la boutique TEST existe.

**Bloc A : vérifier la version dans une copie neuve, sans rien déployer** (environ 30 minutes). C'est le bloc A de `docs/NOTIFICATIONS-PUSH.md` (section 10) ; colle le SHA indiqué dans le message de livraison.

**Bloc C : mettre à jour TEST.** C'est le bloc C de `docs/NOTIFICATIONS-PUSH.md` (section 10), seulement après le contre-audit de Work et ta décision.

- Les migrations 0012, 0013 et 0014 n'ajoutent que des tables, des colonnes et des réglages ; un point de restauration de la base est noté avant.
- La mise à jour conserve le mode actuel de Boxtal (0013 et 0014 n'y touchent pas) : coupé tant que tu ne l'as pas activé.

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

**Retour arrière :** dans STUDIO, Expéditions › « Coupé » arrête tout appel à Boxtal sans rien effacer, sauf « Vérifier la connexion » si tu la demandes ; les webhooks des colis déjà créés restent appliqués (section 3). Les retours arrière du code et de la base sont ceux de `docs/NOTIFICATIONS-PUSH.md`, section 10. Restaurer une copie de la base met « à vérifier » les commandes encore expédiables (section 3, Bordereaux). Un retour arrière par le Time Travel de Cloudflare ne passe pas par cette barrière : laisse alors Boxtal coupé et compare avec le Sandbox avant de le réactiver.

## 10. Décisions du fondateur et blocages

- **Compte de particulier sans SIRET :** le guide officiel de l'API v1 exige le paiement différé par prélèvement pour commander ; une intégration publique indique la même exigence en v3, avec un contact de facturation enregistré comme société. Réponse de Boxtal attendue ; c'est bloquant pour la production, pas pour le Sandbox.
- **Frais d'API :** un comparatif tiers (tarifs vérifiés le 23 octobre 2026) décrit Boxtal sans abonnement, chaque envoi étant payé, et mentionne l'API v3 et la carte. Ce n'est pas une source de Boxtal : la réponse à ta question fera foi.
- **Prix de livraison :** dans le devis Sandbox d'une intégration publique (colis de 0,5 kg, Paris → Lyon), Chrono 2Shop Direct coûte 5,40 € TTC (client : 4,90 €) et Mondial Relay Domicile France 8,66 € TTC (client : 8,50 €). Le devis du Sandbox sur ton compte, avec le vrai poids, tranchera. D'autres offres de ce devis étaient moins chères (Mondial Relay C.pourToi en relais, Chrono 2ShopDirect Retour à domicile).
- **Poids et dimensions** d'un hoodie emballé : les valeurs par défaut (1 kg, 35 × 28 × 6 cm) ne sont pas tes mesures. Tu as déclaré un sachet de 55 × 45 cm, environ 711 g (S), 821 g (M) et 872 g (L), et une épaisseur de 10 cm seulement estimée. Règle le colis dans STUDIO (Offres et colis) avant d'interpréter une simulation de tarif.
- **Chrono2ShopDirect** : réservé aux expéditeurs professionnels d'après la liste officielle des offres ; à confirmer pour ton compte, sinon choisir une autre offre relais dans STUDIO.
- **Liens de suivi** : durée de conservation et place dans le journal (proposition en section 5).
- **Transporteur affiché** : la boutique, ses projets de CGV, Stripe et la table des tarifs disent encore « Colissimo » pour le domicile, alors que l'offre retenue est Mondial Relay. Proposition : un libellé unique fourni par le serveur avec le devis, repris par la boutique (Work) et par Stripe ; texte à choisir par toi (« Livraison à domicile » ou « Mondial Relay à domicile ») ; prix inchangés. Rien n'est modifié tant que ce n'est pas décidé ([détail](CORRECTIONS-BOXTAL-2-CLAUDE.md#transporteur-affiché--proposition-à-work-et-au-fondateur)).
- **Carte de la boutique :** option A ou B (section 7), à réaliser par Work.
- **Expéditeur en production :** adresse réelle imprimée sur les bordereaux (ou point de dépôt) ; à décider avant la production.
- **Production :** non prévue dans cette version. Elle demandera une nouvelle livraison, un contre-audit et ta validation.

## 11. Pas encore vérifié

- Le vrai Sandbox : authentification Basic, forme réelle des réponses, codes d'offre et éligibilité de ton compte, recherche par offre avec le code postal seul (sans ville), destinataire relais à l'adresse du point, encodage de `x-bxt-signature`, devis v1 avec les clés de l'application v3, état réel des abonnements (`ACTIVE`, `SUSPENDED`), points relais fermés, ordre réel des événements de suivi.
- L'acquittement d'un webhook en moins de 2 secondes sur Cloudflare.
- Les secrets côté boutique TEST (Pages) et la recherche de points relais depuis la boutique hébergée.
- Le temps de calcul hébergé et les quotas réels.
- Le registre hors base sur le vrai KV : propagation (60 s au plus), quotas, refus d'une seconde écriture sur la même clé en moins d'une seconde.
- Le protocole Time Travel ([DONNEES-ET-SAUVEGARDES.md](DONNEES-ET-SAUVEGARDES.md#retour-arrière-time-travel--protocole)) : jamais exécuté.
- L'impression d'un bordereau réel et un dépôt chez un transporteur (exclus : Sandbox seulement).
