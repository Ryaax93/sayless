# SAYLESS 2.0 — second contre-audit indépendant Boxtal

29 novembre 2026 — Work. Code examiné : **`fb52dad84c11f61ab2069f4628043940f50c684f`**. Branche d'audit : **`work/audit-boxtal-2-fb52dad`**, créée directement depuis ce commit.

## Verdict

**NO GO pour valider le bloc C et poursuivre la connexion Boxtal Sandbox sur cette livraison.** Les dix anciens critères rouges sont corrigés sur leurs scénarios exacts, sans changement d'assertion. Deux extensions importantes restent en échec : restauration d'une commande encore impayée dans la copie, puis paiement rejoué ; création d'abonnements par une invocation dont le bail a expiré et a été repris.

Ce verdict concerne la fiabilité de cette intégration dans **Cloudflare TEST**. Il ne signale pas un achat réel constaté : les fournisseurs sont simulés et le client Boxtal reste limité aux hôtes Sandbox. La migration additive et les compilations passent. Un déploiement laissant Boxtal coupé n'exercerait pas ces défauts, mais ne constituerait pas une validation de la connexion demandée. Aucune autorisation de production n'est donnée.

Livraison de Work : **six nouveaux tests, les preuves, ce rapport et le document de transmission**. Aucun correctif du backend de Claude appliqué unilatéralement ; aucun fichier commercial ou de déploiement modifié.

## Méthode et preuves

- Lecture de la [réponse de Claude](https://github.com/Ryaax93/sayless/pull/1#issuecomment-7257274757), de sa [validation Windows](https://github.com/Ryaax93/sayless/pull/1#issuecomment-7258832525), de `CORRECTIONS-BOXTAL-CLAUDE.md`, de `BOXTAL.md`, du diff complet depuis le premier audit, des chemins de restauration, de notification, de suivi et de coordination.
- Comparaison des fichiers d'origine avec `441901cb5479bf7dbf666f8d44ee2a6d902ef043` : anciens tests Work, aides, B01–B23 et simulateur Boxtal **identiques octet par octet**. Empreintes dans [unchanged-tests.json](qa/boxtal-review-2/unchanged-tests.json).
- Installation depuis le verrou inchangé avec `npm ci --ignore-scripts --no-audit --no-fund`. Exécution locale Linux, Node **24.22.3**, npm **11.19.1**, Miniflare **5.20261123.1-beta**, Wrangler **4.168.0**. Vraie D1 locale/workerd ; transports Stripe, Boxtal, Apple, Discord et e-mail simulés. Appels externes bloqués par le banc.
- Journal PowerShell fourni entièrement analysé ; original non republié car il contient les chemins du PC. SHA-256 : `c78294251dea12d51c5fc1c442e5c532a1769595ab09cdf0b9ea7a8aa4336811`. [Observations Windows](qa/boxtal-review-2/windows-observations.json).
- Journaux Ubuntu et Windows de la [CI 46271537614](https://github.com/Ryaax93/sayless/actions/runs/46271537614) lus ; checkout de `fb52dad` retrouvé, suites, compilations et audits vérifiés. [Synthèse des deux jobs](qa/boxtal-review-2/ci-observations.json). Les nouveaux tests BX2 n'ont été exécutés par Work que sous Linux ; ils ne sont pas compris dans cette ancienne CI.
- Aucun compte Cloudflare ou Boxtal ouvert, aucun secret lu, aucune requête d'achat externe. La conservation de l'environnement hébergé est évaluée par le code et les migrations, pas par une inspection de sa base réelle.

## Résultats complets

| Suite locale | Réussites / tests |
| --- | ---: |
| Frontend | 74 / 74 |
| Inventaire | 16 / 16 |
| Backend et STUDIO, dont B01–B23 et BC01–BC09 | 166 / 166 |
| Intégration boutique/backend | 13 / 13 |
| Revue historique | 4 / 4 |
| Revue v1.3 | 2 / 2 |
| Revue v1.4 | 6 / 6 |
| Risque e-mail v1.4 | 1 / 1 |
| Push, premier audit | 15 / 15 |
| Push, deuxième audit | 10 / 10 |
| Push, troisième audit | 5 / 5 |
| Apple Push | 3 / 3 |
| Premier contre-audit Boxtal, inchangé | 16 / 16 |
| Transport D1 strict | 1 / 1 |
| WebAuthn avec bibliothèque activée | 25 / 25 |
| **Total des suites existantes** | **357 / 357** |
| Contrôles commerciaux, hors `node:test` | **13 / 13** |
| Nouveaux contrôles BX2-A1 à A4 | **4 / 4** |
| Nouveaux critères BX2-R1 et R2 | **0 / 2** |

Les 25 contrôles WebAuthn sont déjà inclus dans les 357. Total distinct `node:test` avec les nouveaux critères : **361 réussites / 363**, deux échecs métier, zéro test annulé ou ignoré. Les réexécutions comparatives ne sont pas ajoutées à ce total.

Les compilations boutique ordinaire, boutique TEST fermée, STUDIO, Worker TEST en `--dry-run` et fonctions Pages réussissent. Le contrôle de taille trouve **1 172 Kio** pour le Worker et **162 Kio** pour Pages, sans `nodejs_compat`. Aucun déploiement exécuté. `npm audit --json` et `npm audit --omit=dev --json` : **zéro vulnérabilité dans les deux cas**. Dépendances inchangées.

Les avertissements locaux npm de configuration proxy et la dépréciation indirecte `node-domexception` ne sont ni des erreurs D1 ni des vulnérabilités signalées par l'audit. Les journaux expurgés sont dans [qa/boxtal-review-2](qa/boxtal-review-2/).

## Vérification BX-R1 à BX-R7

| Critère initial | Résultat du test original et lecture indépendante |
| --- | --- |
| BX-R1, séparation des environnements | 403 sur webhook signé en production, zéro écriture ; garde commune du client et du cron. Mode coupé contrôlé route par route par BC01. Réserve sur l'environnement absent ci-dessous. |
| BX-R2a/b, notifications perdues | Les deux tests passent. État, journal et intentions de notification sont conditionnés à la marque de transition et écrits dans le même lot D1. Le renvoi répare l'ensemble une seule fois. Le notifier réel expose `statements` ; le secours après commit concerne les doubles de test. |
| BX-R3, suivi qui recule | Livré reste final, annulation refusée. Version `rev`, comparaison des dates/rangs et transactions vérifiées. BX2-A4 ajoute douze événements document/suivi concurrents puis un ancien statut : une seule intention d'e-mail et une seule notification par effet. |
| BX-R4/R4b, abonnements | Deux appareils ordinaires : deux abonnements, pas quatre ; suspendu signalé en erreur. Relecture après bail, rotation du secret et remplacement sont couverts. **Protection incomplète après expiration : BX2-R2.** |
| BX-R5a/b, devis | Montant absent et devise USD refusés ; cents stricts et HT ≤ TTC ; aucune marge calculée sur une offre invalide. Les prix client restent 75 €, 4,90 € et 8,50 €. |
| BX-R6, incidents répétés | Une seule notification pour le même incident sans date après plusieurs lectures ; identité persistante indépendante de l'heure locale. |
| BX-R7, ancienne copie | Le cas original d'une commande déjà payée est bloqué par une ligne `uncertain`. **Protection incomplète pour une commande payée après la copie : BX2-R1.** |

Les six contrôles BX-A1 à A6 passent également : réponses perdues, huit reprises d'achat concurrentes, HMAC indépendant, webhooks dupliqués, migration 0012, rollback, sauvegarde, passkey et vrai Wrangler local. Il ne faut pas interpréter la réussite de ces scénarios comme une preuve universelle d'absence de doubles effets.

## Anomalies nouvelles à corriger

### BX2-R1 — restauration avant paiement : deux bordereaux pour une commande

**Priorité haute, bloque la validation complète de BX-R7.** Code : [`restoreShippingBarrier`](https://github.com/Ryaax93/sayless/blob/fb52dad84c11f61ab2069f4628043940f50c684f/backend/src/shipping.mjs#L1175).

Reproduction indépendante :

1. Créer une tentative Stripe TEST ; commande `pending` ; prendre la copie D1.
2. Confirmer le paiement et acheter un bordereau chez le simulateur : compteur 1.
3. Restaurer la copie ; rejouer le même webhook Stripe signé. La commande repasse normalement `paid`, avec ses coordonnées.
4. Demander le bordereau dans STUDIO, avec une réauthentification valable.

**Observé :** `result=created`, deux requêtes de création et **deux achats fournisseur simulés**. **Attendu :** un seul achat, reprise bloquée jusqu'au rapprochement.

La barrière parcourt uniquement les commandes déjà `paid`/`partially_refunded` avec coordonnées à l'instant de la restauration. La commande `pending` n'est pas marquée ; le paiement rejoué ne pose pas de barrière ultérieure. L'index unique ne protège pas contre une ligne perdue par restauration.

Correction attendue de Claude : conserver un état durable de restauration/rapprochement, couvrant les commandes préexistantes non encore payées et les paiements récupérés ultérieurement. Refuser la création à la frontière d'achat tant que l'incertitude historique n'est pas levée, sous réauthentification et journalisation. Une simple coupure globale réactivable sans rapprochement ne suffit pas. Prévoir également les copies antérieures à 0012, les commandes sans coordonnées dans la copie et celles apparues après celle-ci. Ne jamais empêcher Stripe de réconcilier correctement un paiement pour contourner ce défaut.

Test livré : `BX2-R1` dans [boxtal-second-open-issues.test.mjs](../tests/review/boxtal-second-open-issues.test.mjs). Échec identique avec le limiteur D1 à 16 et sans limite.

### BX2-R2 — reprise de bail : ancien propriétaire encore autorisé à souscrire

**Priorité moyenne, bloque la garantie de coordination BX-R4.** Code : [`ensureSubscriptions`](https://github.com/Ryaax93/sayless/blob/fb52dad84c11f61ab2069f4628043940f50c684f/backend/src/shipping.mjs#L974).

Le test simule une première lecture D1 de 25 secondes et deux prises de bail de 20 secondes chacune, à horloge contrôlée. Chaque opération est sous les 30 secondes documentées pour D1 ; le cumul dépasse le bail de 60 secondes calculé depuis `now` capturé avant ces appels. L'invocation A est retenue après ses lectures. B reprend les baux expirés et crée les deux abonnements. A reprend ensuite avec sa liste vide et ses anciennes lignes.

**Observé :** A et B répondent **HTTP 200** ; **quatre abonnements chez le fournisseur, deux lignes en base**. **Attendu :** aucune création par le propriétaire périmé, au maximum un abonnement par type/destination, et aucun faux succès.

Le `POST subscribe` n'est précédé d'aucun renouvellement/contrôle effectif de propriété. Le garde-fou `WHERE lease_owner = token` intervient seulement après l'effet externe ; son nombre de lignes modifiées n'est pas vérifié. Le test ne modifie ni les réponses Boxtal ni les résultats SQL.

Correction attendue : concevoir un protocole de tentative qui interdise une nouvelle création pendant une issue externe incertaine ; calculer/renouveler le bail avec une heure fraîche, refuser les anciens propriétaires, contrôler chaque résultat conditionnel. La seule lecture du propriétaire avant un POST n'est pas une garantie d'exclusion sur l'appel externe. Sans clé d'idempotence documentée chez Boxtal, privilégier une reprise conservatrice avec rapprochement ; ne pas reprendre aveuglément une écriture expirée. Tester aussi la perte de réponse après création et la visibilité différée d'un abonnement dans la liste distante, qui n'est pas prouvée fortement cohérente.

Test livré : `BX2-R2`, même fichier ; même échec avec et sans limiteur. Aucun doublon de notification client n'est démontré par ce test : il démontre les abonnements distants supplémentaires et le faux succès local.

## Migration 0013, sauvegardes et accès

0013 ajoute cinq colonnes à `shipping_labels` et la table `boxtal_subscriptions`. Pas de suppression, de remplacement de données, de changement de secret ou de clé VAPID. BC09 vérifie la migration via le vrai CLI Wrangler **local** et une seconde application sans effet.

BX2-A1 ajoute une base 0012 peuplée avec abonnement push, réception/failures, authentificateur logiciel, codes de secours, jeton VAPID et bordereau. Toutes les anciennes valeurs sont conservées. Réauthentification réussie après migration ; chiffrement RSA-OAEP/AES et restauration de la copie réussis ; connexion avec la même passkey logicielle. Le cache de jeton VAPID est volontairement absent des copies, contrairement aux clés de configuration.

BX2-A2 injecte une collision sur la dernière table de 0013 : rollback de toutes les colonnes ajoutées, copie avant/après identique.

**Nuance importante : 0013 conserve `boxtal_mode`, elle ne force pas `off`.** Si l'environnement est déjà Sandbox, il le reste ; BX2-A1 le démontre. « Boxtal reste coupé » n'est vrai que si le réglage était coupé avant la migration.

Le script de mise à jour retrouve D1 et KV par nom, réutilise leurs identifiants et évite de renvoyer les secrets déjà installés. Ces scripts/configurations n'ont pas changé dans ce correctif. Leur comportement ne prouve pas les liaisons actuellement présentes dans le compte : comparer les identifiants, l'origine/RP ID, l'inscription iPhone et les noms de secrets avant toute future mise à jour. Ne pas recréer de ressource ni régénérer les clés. Une passkey logicielle ne constitue pas un nouveau test Face ID physique.

### Time Travel n'est pas un simple redéploiement

La documentation officielle décrit une restauration **en place**, avec annulation des requêtes D1 en vol, et une fenêtre de **sept jours en Free** ([Cloudflare](https://developers.cloudflare.com/d1/reference/time-travel/)). Elle ne rejoue pas `restoreDatabase` ni sa barrière métier.

Conséquences déduites du code SAYLESS : le réglage `boxtal_mode`, les protections de doublons, les sessions, les passkeys révoquées et les codes de secours consommés reviennent eux aussi à leur état ancien. Boxtal, Stripe, Resend et KV ne sont pas rembobinés avec D1. Mettre « Coupé » **avant** une restauration ne suffit pas si le point restauré contient `sandbox`.

Protocole à compléter par Claude avant usage : mise en maintenance hors de la D1 restaurée, arrêt des effets externes et des invocations en cours, copie de l'état courant et des références fournisseur, restauration isolée, rapprochement des paiements/envois/e-mails et des révocations d'accès, contrôle des migrations, puis réouverture explicitement autorisée. Aucun Time Travel exécuté pendant cet audit. Un redéploiement ordinaire sur les mêmes liaisons ne rembobine pas ces données.

## Limiteur D1 et Windows

Le limiteur se trouve uniquement dans `tests/backend/helpers.mjs`. Recherche négative dans `backend`, `functions`, `ops`, `studio`, `public` et les deux bundles compilés : aucune importation/variable du guichet local. Il limite les opérations vers workerd **par processus de test**, pas les commandes clientes, pas le Worker déployé.

Lecture du `finally` et test BX2-A3 : 64 opérations, exactement 64 appels, une erreur injectée renvoyée telle quelle, aucune reprise, tous les créneaux libérés. Pic 16 en réglage normal, pic 64 avec `SAYLESS_D1_SLOTS=0`.

Comparaison complémentaire sans limiteur : **34 scénarios, 32 réussites et les mêmes deux nouveaux échecs** ; t01, t02, D1-W1, les seize anciens tests, BC01–BC09 et les quatre nouveaux contrôles passent. Pic D1 réellement observé : **300** opérations en vol. D1-W1 : **26 checkouts acceptés, 274 refus pour réservation, 130/130 webhooks HTTP 200, zéro erreur de transport**. [Journal](qa/boxtal-review-2/concurrency-unbounded.txt).

Le journal du fondateur confirme la disparition des erreurs D1 sur son PC avec le réglage normal : t01 66,6 s, t02 68,1 s ; aucune trace D1 écrite. Les deux jobs CI sont cohérents. Je ne reproduis pas rétroactivement la cause exacte des anciennes erreurs Windows : l'épuisement/la saturation des connexions locales demeure une explication étayée, pas une mesure directe de l'ancien incident. Les scénarios métier ne sont pas sérialisés en totalité ; les erreurs d'environnement ne sont pas converties en succès. Le limiteur change l'ordonnancement, d'où le contrôle comparatif et les courses forcées indépendantes.

## Sandbox, données personnelles et contrat externe

Les hôtes d'appel sont constants : `api.boxtal.build` et `test.envoimoinscher.com`. Redirections refusées, secrets seulement en en-tête Basic, corps bornés, `production` et environnement inconnu refusés avant traitement du webhook. Aucune route d'achat Boxtal de production ni clé de production utilisée. Les guides officiels décrivent les commandes Sandbox comme fictives et non facturées ; aucun appel privé n'a été fait pour le vérifier sur le compte du fondateur.

**Réserve de configuration :** `ENVIRONMENT` absent, vide ou nul reste autorisé pour compatibilité du banc. Sur les configurations TEST examinées il vaut explicitement `staging`. Cela ne permet pas d'acheter sur l'hôte production, mais ne constitue pas une isolation absolue contre une D1 de production mal liée. Proposition : refus par défaut aux entrées déployables et environnement explicite dans les fixtures, à coordonner sans altérer les assertions originales.

Les sources officielles Boxtal ont été relues par GET public. Les documents métier sont identiques à ceux du premier audit ; seul l'horodatage de l'enveloppe HTTP/JSON varie. [Empreintes et comparaison](qa/boxtal-review-2/official-recheck.json). Routes, Basic v3, offres et signature HMAC sur corps brut restent cohérents. Restent à prouver en vrai Sandbox : réutilisation des clés v3 pour le devis v1, encodage effectif de signature, réponses relais/bordereau, éligibilité de l'offre Chrono et accusé webhook en moins de deux secondes. Le commentaire de `boxtal.mjs` affirmant les clés v3 « acceptées » par v1 doit rester présenté comme une hypothèse tant que ce test n'est pas fait.

Les contacts sont chiffrés ; les notifications Discord/push n'incluent pas les coordonnées ou l'URL de suivi. **Mais les liens de suivi ne sont pas anonymes.** Ils sont conservés en clair dans `shipping_labels.tracking_url` et dans le détail de l'événement `shipped`, puis dans les copies chiffrées. Une URL peut contenir un numéro de colis, un code postal ou un jeton d'accès. L'autorisation HTTPS/hôte ne la rend pas anonyme ; `purgeContacts` ne la supprime pas. La phrase générale « aucune donnée de client dans les tables Boxtal/le journal » doit donc être corrigée.

Réserve avant données réelles : définir avec le fondateur la durée et le mécanisme de suppression/anonymisation des liens, séparer le lien sensible du journal métier immuable, éviter les URL complètes dans toute télémétrie et prendre en compte leur réapparition après restauration. En Sandbox, n'utiliser que des données fictives et des boîtes de test. Ne pas supprimer aveuglément les paramètres d'une URL nécessaire au suivi.

Boutique : tarif final serveur inchangé ; points relais contrôlés par fraîcheur de cache, pas revalidés en direct à chaque paiement. La carte indépendante n'est pas livrée par ce correctif. L'intitulé « Colissimo » reste incohérent si l'offre domicile choisie est Mondial Relay : à coordonner avant l'ouverture client, sans modifier les tarifs. Les dimensions par défaut ne sont pas les mesures déclarées : renseigner les vrais colis avant d'interpréter une marge.

## Offre gratuite et recette hébergée

Les limites publiées sont vérifiées sur les sources officielles : Workers Free **10 ms de CPU par invocation HTTP/cron**, 100 000 requêtes/jour, 50 sous-requêtes externes, 128 Mo mémoire ([Workers](https://developers.cloudflare.com/workers/platform/limits/)). D1 Free : **50 appels par invocation**, un batch comptant pour un appel ; 5 millions de lignes lues et 100 000 écrites par jour ([limites](https://developers.cloudflare.com/d1/platform/limits/), [tarification](https://developers.cloudflare.com/d1/platform/pricing/)). KV : surveiller notamment 1 000 écritures/jour et 1 Go de stockage ([KV](https://developers.cloudflare.com/kv/platform/limits/)).

B17 mesure un webhook expédié à **sept requêtes D1, zéro appel externe** ; R17 et les budgets de la relève restent verts. Les tailles des bundles passent. Ces résultats **ne mesurent pas le CPU Cloudflare**, le temps d'accusé du webhook, ni les volumes réels de lignes lues/écrites. Les branches de concurrence et de sauvegarde doivent être observées en TEST, avec métriques expurgées. Une absence de vulnérabilité npm ne prouve pas la sûreté métier.

La [transmission à Claude](HANDOFF-BOXTAL-2-WORK.md) fournit les commandes locales et le protocole de recette réelle **à exécuter seulement après corrections, nouvel examen et autorisation du fondateur**. Aucun déploiement, aucune fusion, aucun achat, aucun changement de main, v2, branches Claude, domaine ou boutique publique pendant cette mission.
