# Corrections Boxtal BX-R1 à BX-R7 — Claude

**29 novembre 2026.** Réponse au [contre-audit de Work](CONTRE-AUDIT-BOXTAL-WORK.md) sur `c9bbf2b` (verdict **NO GO** pour Cloudflare TEST). Base : `441901c`, la branche `work/audit-boxtal-c9bbf2b` reprise telle quelle (avance rapide). Livraison : le commit qui ajoute ce rapport, identique sur `claude/integration-v2` et `claude/verification-v2` ; son SHA, la CI Linux et Windows et le diagnostic Windows sont sur la [PR nº 1](https://github.com/Ryaax93/sayless/pull/1) (brouillon).

Sandbox uniquement. Aucun déploiement, aucune fusion, aucun achat d'étiquette, rien sur `main` ni `v2`. Boutique publique, prix client (hoodie 75 €, relais 4,90 €, domicile 8,50 €), stock (S8/M14/L5 jamais activé seul), dépendances et direction artistique inchangés.

## 1. En bref

- **Les dix critères BX-R de Work passent**, sans modification de ses fichiers : assertions, simulateur et aides de `tests/review/` sont identiques à `441901c`. BX-A1 à BX-A6 et B01 à B23 passent aussi, inchangés.
- Corrections dans le périmètre de Claude : backend, base (migration additive **0013**), STUDIO.
- Neuf scénarios complémentaires, **BC01 à BC09** (`tests/backend/boxtal-corrections.test.mjs`), couvrent les cas que Work demandait de vérifier en plus des dix critères.
- Les seize contrôles de Work tournent désormais en CI Linux et Windows (`npm run test:review:boxtal`) et dans le bloc A de vérification.
- **Windows :** la cause la plus probable des `ECONNRESET` est la file d'attente des connexions TCP de Windows, dépassée par le banc d'essai. Correction dans le banc seulement ; scénarios, erreurs et assertions intacts. **Confirmé sur ton PC le 29 novembre** (bloc A sur `fb52dad` : 357/357, aucune erreur D1 ; section 10).
- **Suite :** le second contre-audit de Work (NO GO, BX2-R1 et BX2-R2) est corrigé dans [`CORRECTIONS-BOXTAL-2-CLAUDE.md`](CORRECTIONS-BOXTAL-2-CLAUDE.md).

| ID | Défaut reproduit par Work | Correction | Preuves |
| --- | --- | --- | --- |
| BX-R1 | Webhook Sandbox appliqué avec `ENVIRONMENT=production` | Garde d'environnement commune, webhook refusé avant toute lecture ou écriture ; politique « Coupé » vérifiée côté serveur, route par route | BX-R1, BC01 |
| BX-R2a/b | Notification « prêt » ou « retrouvé » perdue après une panne D1 | Transition et notifications dans le même lot D1, pour toutes les transitions d'un bordereau | BX-R2a, BX-R2b, BC02 |
| BX-R3 | « Livré » puis ancien « annoncé » : le suivi recule, Annuler revient | Ordre du transporteur, rangs de progression, états finals, écriture gardée par une version | BX-R3, BC03 |
| BX-R4/R4b | Quatre abonnements au lieu de deux ; SUSPENDED annoncé actif | Coordination en base (bail, relecture), ACTIVE exigé, SUSPENDED, doublons et rotation du secret signalés | BX-R4, BX-R4b, BC05 |
| BX-R5a/b | Prix absent lu comme zéro ; prix en dollars comparé aux euros | Devis stricts : euro exigé, montants valides, HT ≤ TTC ; offre écartée et comptée | BX-R5a, BX-R5b, BC06 |
| BX-R6 | Même incident sans date : trois alertes | Identité d'incident gardée en base, indépendante de l'heure de lecture | BX-R6, BC04 |
| BX-R7 | Restauration d'une copie ancienne : second achat | Barrière de restauration : commandes expédiables « à vérifier », aucun achat avant ta décision | BX-R7, BC07 |

## 2. BX-R1 — environnement et « Coupé »

**Garde d'environnement** (`sandboxAllowed`, `boxtal.mjs`) :

- autorisés : `staging` (Worker et boutique de TEST), `test` (bancs), `local`, et `ENVIRONMENT` absent (bancs et scripts locaux) ;
- `production` : refus `production_refused` ; toute autre valeur (`preview`…) : refus `environment_refused`.

Hors de ces environnements :

- le webhook répond **403 avant de lire le corps** et avant toute écriture (aucun événement noté, aucune étape) ;
- aucun client Boxtal n'est construit (`createBoxtal` renvoie `null`) ;
- la tâche planifiée saute les étapes Boxtal (balayage, relève, cache).

Le code ne connaît toujours que les hôtes du Sandbox. **Limite :** une future configuration de production devra déclarer `ENVIRONMENT=production` ; sans déclaration, c'est le régime des bancs locaux qui s'applique (Sandbox seul).

**Politique « Coupé »** (`boxtal_mode = off`), vérifiée par le serveur pour chaque route et pas seulement par les boutons masqués :

| Opération | Coupé |
| --- | --- |
| Bordereau d'une commande, bordereau d'essai, annulation, PDF, « Actualiser », abonnements, simulation des tarifs | Refusé : `409 shipping_off`, aucun appel |
| Décision « il existe chez Boxtal » (relue chez Boxtal) | Refusée : `409 shipping_off` |
| Décision « aucun envoi chez Boxtal » | Permise : décision locale, aucun appel |
| Relève planifiée du suivi | Aucune |
| Points relais de la boutique | `relay_unavailable` (comportement existant) |
| « Vérifier la connexion » | Permise : seule lecture, demandée par toi |
| Webhook d'un colis déjà créé | Appliqué : information reçue, aucun appel |
| Bordereau resté « en cours » (Worker arrêté pendant l'appel) | Mis « à vérifier » : opération locale |

BC01 contrôle chaque ligne et compte les requêtes reçues par le Boxtal simulé.

## 3. BX-R2 — notifications écrites avec la transition

Chaque transition d'un bordereau passe par `transition()` (`shipping.mjs`). Un seul lot D1 contient :

- la mise à jour, gardée par l'état attendu ; elle pose une marque unique et augmente la version (`rev`) ;
- les écritures dépendantes : journal, ligne d'expédition, étapes de commande, e-mail, **intentions de notification** (Discord et iPhone, avec leur file d'envoi). Chacune n'est écrite que si la marque posée est bien celle de la ligne.

Une panne n'importe où dans le lot n'écrit rien. Le renvoi (webhook de Boxtal, relève, balayage, nouvel essai) rejoue la transition et ses notifications ensemble ; les clés uniques empêchent tout doublon. L'envoi vers Discord et Apple reste asynchrone et idempotent, comme avant.

Transitions concernées : création, refus, réponse incertaine, balayage « à vérifier », décision du fondateur, annulation et sa fin, bordereau prêt (webhook et relève), rattachement par webhook (créé, retrouvé, doublon), suivi et incidents.

Les notifications sont préparées par `notify.statements()` (`notify.mjs`), qui lit une fois les canaux configurés. Un banc qui remplace le notifieur sans cette fonction reçoit les notifications après le lot, seulement si la transition a eu lieu ; le notifieur réel a toujours cette fonction.

## 4. BX-R3 — suivi ordonné, protégé au moment d'écrire

Décision par une fonction pure (`trackingDecision`), puis écriture gardée par la version lue (`rev`). Si une autre écriture est passée entre-temps, le lot ne s'applique pas et la décision est recalculée sur la ligne à jour (quatre essais). Au-delà, le webhook répond 500 et Boxtal le renvoie ; la relève réessaie au passage suivant.

| Cas | Règle |
| --- | --- |
| Dates du transporteur différentes | La plus récente l'emporte (date sans fuseau lue en UTC, pour ordonner seulement) |
| Date absente ou égale | Rang de progression : annoncé < déposé < en transit, incident < en livraison, tentative manquée < en relais < livré, retourné ; un rang inférieur ne remplace jamais le statut retenu |
| Tentative manquée puis remise en livraison | Appliqué (plus récent, ou rang égal ou supérieur) |
| Après « livré » ou « retourné » | Plus rien ne change ; un retour signalé après une livraison n'est pas appliqué (le retour d'un client livré suit le parcours des retours) |
| Ancien « en route » reçu après la livraison | Ignoré : aucune étape, aucun e-mail « Ta commande est en route » tardif |
| Annulation | Seulement si rien n'a été déposé : statut absent ou « annoncé », état non final ; vérifié aussi par la base au moment d'écrire |

L'étiquette, la ligne d'expédition, les étapes de la commande et les actions de STUDIO restent cohérentes : tout est écrit dans le même lot. BC03 couvre les deux ordres d'arrivée de deux événements simultanés et une lecture ancienne suivie d'un lot plus récent.

## 5. BX-R4 — abonnements coordonnés en base

Table `boxtal_subscriptions` (migration 0013), clé : empreinte de l'application (dérivée de la clé d'accès, jamais la clé), type d'événement, adresse de rappel.

- **Bail de 60 s** : pour chaque type sans abonnement actif, une seule instance prend le bail en base. La liste de Boxtal est **relue après le bail** ; l'abonnement n'est créé que s'il manque toujours.
- **Réponse perdue** : état « incertain », bail gardé jusqu'à son terme. Boxtal est relu avant toute nouvelle création. Aucune clé d'idempotence n'est supposée chez Boxtal.
- **La liste de Boxtal fait foi** : un abonnement présent est adopté, même pendant le bail d'une autre instance, sans création.
- **ACTIVE exigé.** SUSPENDED : `409 subscription_suspended`. Deux actifs pour le même type : `409 subscription_duplicate`. Jamais un faux « actif », jamais un abonnement de plus.
- **Secret :** son empreinte (HMAC, jamais le secret) est notée à la création, ou prouvée par le premier webhook signé reçu pour ce type. Secret du Worker changé ensuite : `409 subscription_secret_changed`. Abonnement retrouvé sans réponse ni webhook : actif, mais « secret à confirmer par le premier webhook reçu » dans STUDIO et la santé du site. Abonnement remplacé chez Boxtal (autre identifiant) : l'ancienne preuve ne vaut plus.

BC05 couvre la réponse perdue avec et sans création chez Boxtal, le bail puis la relecture, la rotation du secret (y compris pour un abonnement retrouvé), le remplacement et les doublons.

## 6. BX-R5 — devis stricts

`parseQuote` (`boxtal.mjs`) écarte une offre si :

- la devise n'est pas explicitement l'euro ;
- un montant est absent, vide, négatif ou mal écrit (`6 €`) ;
- le HT dépasse le TTC.

Les montants sont lus exactement en centimes (virgule ou point décimal), sans calcul en virgule flottante. Les offres écartées sont comptées et STUDIO l'indique ; aucune marge n'est calculée pour elles. Les tarifs payés par le client ne sont pas lus depuis ce devis et restent 4,90 € et 8,50 € (vérifié par BC06).

## 7. BX-R6 — un incident, une alerte

Colonnes `incident_seq` et `incident_key` (statut et date du transporteur). La notification porte le numéro de l'incident, plus l'heure de lecture.

- Même incident relu (webhook, relèves), daté ou non : aucune nouvelle alerte.
- Nouvel incident : passage d'un statut normal à un incident, autre type d'incident, ou même incident à une date strictement plus récente.
- Après livraison ou retour : alerte seulement si l'identité diffère de la précédente, sans changer le statut retenu ni rouvrir d'action.
- Une date apprise plus tard pour le même statut est enregistrée : la suite peut être ordonnée.

## 8. BX-R7 — barrière de restauration

Une copie ne connaît pas les bordereaux achetés après elle. À la restauration (`restoreDatabase`, puis `restoreShippingBarrier`), chaque commande encore expédiable reçoit un bordereau « à vérifier », motif `restored_backup`. Est expédiable une commande payée, avec coordonnées, sans bordereau actif, ni expédiée, ni remise, ni retournée.

- L'index unique interdit alors tout nouvel achat pour elle.
- Tu cherches le numéro de la commande dans le Sandbox, puis tu décides sous Face ID : « il existe » avec la référence (relue chez Boxtal) ou « aucun envoi ». Décision journalisée.
- Commandes, historique, preuves et accès sont conservés ; aucun nouvel identifiant n'est tenté automatiquement.
- L'exercice de restauration (`scripts/restore-backup.mjs`) affiche le nombre de commandes ainsi bloquées.

Un simple redéploiement sur les mêmes D1 et KV ne rembobine rien : la barrière ne concerne que l'activation d'une copie.

**Limite :** un retour arrière de la base par le Time Travel de Cloudflare se fait hors du code, donc sans cette barrière. La procédure de retour arrière le dit désormais : laisser Boxtal coupé et comparer les commandes avec le tableau de bord du Sandbox avant de le réactiver (`docs/NOTIFICATIONS-PUSH.md`, section 10).

## 9. Durcissements complémentaires (section 4 de Work)

- Client Boxtal : redirections jamais suivies (`redirect: 'manual'`). Une redirection compte comme une panne passagère en lecture, une issue inconnue en écriture.
- Corps lus par morceaux et bornés, sans tout charger en mémoire : webhook 64 Kio (taille annoncée refusée d'abord), réponses de Boxtal 512 Kio.
- BC08 couvre les deux.

## 10. Windows : `ECONNRESET` pendant t01

**Constat sur ton PC** (`c9bbf2b`, Windows 10.0.26300, 8 processeurs) :

- `test:review:d1` passe : 300 clients, zéro erreur ;
- t01 échoue dans la suite backend : 1 × 200, 100 × 409, 99 × 503 ; 99 `ECONNRESET` pendant t01, 131 dans la suite ;
- les erreurs arrivent par rafales, sur les premières requêtes de chaque client (`INSERT INTO rate_limits`, `SELECT n FROM`).

**Mécanisme mesuré ici :**

- Miniflare 5 ouvre une connexion TCP locale par requête D1 simultanée, sans limite.
- Pendant t01, sans limite : jusqu'à 200 requêtes en vol et 398 connexions ouvertes.
- `node --test` lance en parallèle autant de fichiers que de processeurs moins un : 7 sur ton PC, 3 sur le serveur Windows de la CI, 1 ici.

**Cause la plus probable :**

- Windows plafonne la file des connexions en attente ; d'après le support réseau de Microsoft, elle est d'environ 200 sur les versions récentes, et les demandes au-delà sont refusées aussitôt ([Microsoft](https://github.com/microsoft/CSS_SQL_Networking_Tools/wiki/Server-has-a-Connection-Backlog)).
- Avec la protection contre les attaques SYN, la connexion est alors réinitialisée : le client reçoit `ECONNRESET` ([Microsoft](https://learn.microsoft.com/en-us/archive/blogs/wndp/winsock-connect-and-tcp-syn-attack-protection)).
- Cela expliquerait que `test:review:d1` passe seul, alors que t01 échoue quand sept fichiers tournent ensemble et ralentissent le moteur local.
- Ce n'est pas prouvé : sous Linux, même avec une file réduite à 8, l'erreur n'a pas été reproduite ; la CI Windows ne l'a pas montrée sur les versions examinées.

**Correction, dans le banc d'essai seulement** (`tests/backend/helpers.mjs`) :

- au plus 16 requêtes D1 simultanées vers le moteur local, les autres attendent leur tour ;
- aucun réessai ajouté, aucune erreur masquée : chaque erreur du moteur est toujours comptée et affichée, et le contrôle D1 strict de Work échoue toujours s'il en voit une ;
- scénarios inchangés : 200 et 300 clients lancés ensemble se disputent toujours la dernière pièce, et la base sérialise de toute façon les écritures ;
- mesuré sur t01 : pic de 16 requêtes en vol (184 en attente), 45 connexions au lieu de 398, même durée.

Diagnostic : `SAYLESS_D1_SLOTS=0` rétablit l'ancien comportement (sans limite), `SAYLESS_D1_TRACE=1` affiche le pic en fin de fichier. Le code du Worker n'est pas concerné : sur Cloudflare, D1 ne passe pas par ces connexions locales.

Sous Windows, la CI (4 processeurs, trois fichiers en parallèle) passe toutes les suites. Un diagnostic temporaire y a comparé le banc sans limite et avec limite, sept fichiers en parallèle comme sur ton PC : l'erreur n'y est pas apparue, dans aucun des deux cas.

**Ton PC, 29 novembre (bloc A sur `fb52dad`, copie neuve, SHA contrôlé) :** 357/357 tests, 13 vérifications commerciales, `npm audit` à 0, aucun journal D1 ; t01 en 66,6 s et t02 en 68,1 s, réussis ; `test:backend` 166/166 en 189 s ; D1-W1 : 26 achats, 274 refus, 130 webhooks en 200, aucune erreur de transport. La cause exacte des anciennes erreurs reste une explication étayée, pas une mesure directe (Work, second contre-audit).

Durées : sur la même machine, en alternant, l'ancien code (`441901c`) et le nouveau donnent t01 en 40 à 41 s et t02 en 83 à 89 s, soit 2 à 4 % d'écart au total. La suite backend dure ici 575 s au lieu de 358 s la veille : la machine de test a changé entre-temps, et l'ancien code y est aussi lent.

## 11. Vérifications

Exécution locale complète, dans l'ordre de la CI : Linux, Node 22.23.5, npm 10.9.9, `npm ci` depuis le verrou. Services externes simulés, bases locales jetables.

| Suite | Résultat |
| --- | --- |
| `test:backend` (dont B01 à B23 et BC01 à BC09) | 166 / 166 |
| `test:frontend` | 74 / 74 et 13 vérifications commerciales |
| `test:inventory` · `test:integration` | 16 / 16 · 13 / 13 |
| `test:review` · `v13` · `v14` · `risks` | 4 · 2 · 6 · 1, tous réussis |
| `test:review:push` · `push2` · `push3` · `apple` (Work) | 15 · 10 · 5 · 3, tous réussis |
| **`test:review:boxtal` (Work : BX-A1 à BX-A6, BX-R1 à BX-R7)** | **16 / 16** |
| `test:review:d1` (Work, D1-W1) | 1 / 1 : 26 achats, 274 refus « réservé », 130 webhooks en 200, 0 erreur D1 |
| `test:webauthn:bibliotheque` | 25 / 25 |
| **Total** | **357 / 357**, dont les 332 tests existants, 9 nouveaux de Claude et les 16 de Work |
| Builds boutique ordinaire et TEST, `check:cloudflare` (sans déploiement) | Réussis |
| `check-free-plan` | Worker et STUDIO 1 172 Kio (229 Kio compressés), fonctions Pages 162 Kio, limite 64 Mio ; aucun `nodejs_compat` |
| `npm audit` complet · `--omit=dev` | 0 · 0 ; dépendances et verrou inchangés |
| Recette STUDIO dans Chrome (`tests/browser/studio_e2e.py`) | Réussie : aucune erreur, aucune violation CSP ; exercice de restauration compris |

Diagnostics des critères de Work après correction :

| Critère | Observé |
| --- | --- |
| BX-R1 | 403, aucun événement « livré » écrit |
| BX-R2a | 1 notification « prêt » après la panne et le renvoi |
| BX-R2b | 1 notification « retrouvé », 1 seul achat |
| BX-R3 | Reste DELIVERED, final, Annuler indisponible, expédition « livrée » |
| BX-R4 | Réponses 200 et 409, deux abonnements au total |
| BX-R4b | 409 `subscription_suspended`, aucun abonnement actif annoncé |
| BX-R5a · BX-R5b | Offre écartée, aucune marge |
| BX-R6 | 1 notification pour l'incident sans date relu |
| BX-R7 | `in_progress`, 1 seul achat chez le fournisseur simulé |

Budget de l'offre gratuite : webhook de suivi « expédié » 7 requêtes D1 et aucun appel externe (B17) ; relève : 3 colis par passage, budgétés (B12). Migrations : 0013 sur une base 0012 peuplée, lignes conservées et mode de Boxtal conservé (coupé reste coupé, BC09 ; un Sandbox déjà actif le reste, BX2-A1 ; formulation corrigée le 30 novembre) ; 0012 interrompue sans demi-migration (BX-A4) ; vrai Wrangler local, seconde application sans effet (BX-A6, BC09). Restaurations : D06, BX-A3, BC07.

## 12. Ce qui n'est pas prouvé

- Le vrai Sandbox Boxtal : authentification, cotation v1 avec les clés v3, éligibilité de Chrono2ShopDirect (réservée aux expéditeurs professionnels d'après la liste officielle), forme réelle des réponses et des webhooks, encodage de la signature, état réel des abonnements, rapprochement par identifiant externe.
- Le temps de calcul hébergé. (Les résultats sur ton PC sont venus depuis : section 10.)
- L'acquittement d'un webhook en moins de 2 secondes sur Cloudflare.
- Les valeurs du colis : 1 kg et 35 × 28 × 6 cm par défaut, alors que tu as déclaré un sachet 55 × 45 cm, environ 711 / 821 / 872 g (S / M / L), 10 cm d'épaisseur estimés. À confirmer dans STUDIO avant d'interpréter une simulation.
- Le libellé « Colissimo à domicile » de la boutique, alors que l'offre domicile par défaut est Mondial Relay : à harmoniser par Work.

## 13. Demande à Work

Nouveau contre-audit indépendant de cette livraison : les dix critères BX-R, les cas BC01 à BC09, la politique « Coupé », la coordination des abonnements, la barrière de restauration et le limiteur du banc sous Windows.
