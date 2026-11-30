# Contre-audit indépendant Boxtal Sandbox — Work

Date : **29 novembre 2026**. Commit examiné : **`c9bbf2b582b9f9a9159d049d348e54bb61fd645a`**.

[Demande de Claude](https://github.com/Ryaax93/sayless/pull/1#issuecomment-7247632150), [PR nº 1](https://github.com/Ryaax93/sayless/pull/1). Lecture du code, des 23 scénarios Boxtal, de la migration 0012 et de la documentation ; exécution indépendante et comparaison avec les sources officielles.

## Verdict : NO GO pour cette livraison Boxtal sur Cloudflare TEST

Les protections contre les doubles créations ordinaires sont solides dans les scénarios examinés, mais la livraison n'est pas suffisamment stable pour l'ajouter à l'environnement TEST utilisé par le fondateur. **Dix tests supplémentaires reproduisent sept groupes de défauts**, notamment des notifications perdues après panne D1, des suivis qui régressent, des abonnements concurrents en double et un second achat possible après reprise d'une sauvegarde ancienne.

Ce verdict concerne l'intégration Boxtal de `c9bbf2b`. Il n'invalide pas la réception Apple déjà constatée par le fondateur ni le précédent GO ciblé Apple. Il n'autorise ni déploiement, ni fusion, ni achat, ni mise en production. Aucun de ces actes n'a été effectué par Work.

Livraison Work : quatre fichiers de tests indépendants, ce rapport, une transmission technique, une proposition de carte, les preuves et le changelog. **Aucun correctif unilatéral du backend de Claude, aucune modification de dépendance, de design, de prix ou de stock.**

## 1. Défauts reproduits et corrections attendues

Références de lignes ci-dessous : commit audité. Les critères exécutables se trouvent dans [`boxtal-open-issues.test.mjs`](../tests/review/boxtal-open-issues.test.mjs). Son code de sortie **1** est volontaire : les défauts ne sont pas neutralisés par des assertions assouplies ou des tests ignorés.

| ID | Priorité | Observation indépendante | Correction attendue de Claude |
| --- | --- | --- | --- |
| BX-R1 | P2 — isolation | Un webhook Sandbox signé, concernant une étiquette connue, est appliqué avec `ENVIRONMENT=production` : HTTP 200 et une étape « livré » créée. | Garde d'environnement sur le chemin webhook et sur les opérations Boxtal ; refus avant toute écriture dans un environnement non autorisé. |
| BX-R2a/b | P1 — reprise D1 | Panne entre l'état métier et l'insertion de notification : le renvoi est accepté mais `label_ready` ou `label_recovered` reste absent. | Persister l'intention de notification avec la transition dans un même lot, ou assurer une réparation durable et idempotente au renvoi. |
| BX-R3 | P1 — suivi | « DELIVERED » puis ancien « ANNOUNCED » : l'étiquette repasse à ANNOUNCED, `final=0`, STUDIO réactive Annuler. | Transition atomique prenant en compte l'ordre des événements et protégeant les états terminaux ; cohérence étiquette/commande/actions. |
| BX-R4 / R4b | P2 — abonnements | Deux activations simultanées créent quatre souscriptions au lieu de deux ; deux souscriptions SUSPENDED sont annoncées comme configurées. | Coordination durable des créations, rapprochement après réponse incertaine, statut ACTIVE explicite et traitement de SUSPENDED. |
| BX-R5a/b | P2 — tarifs | Un prix XML absent devient zéro ; un prix USD est accepté comme comparable au tarif client EUR. | Validation stricte des montants et de la devise, résultat indisponible si incomplet ou incompatible. |
| BX-R6 | P1 — notifications | Incident sans date fournisseur, relu deux fois : trois notifications identiques. | Identité d'incident persistante, indépendante de l'heure de lecture ; ne réémettre que lors d'un nouvel incident réellement distinct. |
| BX-R7 | P1 — restauration | Sauvegarde avant achat, achat accepté, restauration de cette sauvegarde, nouvel essai : deux créations chez le fournisseur simulé. | Bloquer les créations après restauration jusqu'au rapprochement explicite avec le fournisseur ; conserver les commandes et l'historique. |

### BX-R1 — la garde anti-production ne couvre pas le webhook

`routes.mjs:192–210` vérifie le secret et la signature, mais pas l'environnement. `createBoxtal` construit le client dès que les clés sont présentes ; `boxtalStatus` protège certaines opérations, sans être une garde universelle. Le test change uniquement la déclaration d'environnement du même routeur et envoie un événement signé d'une référence connue.

**Portée exacte :** il faut une mauvaise configuration ou une réutilisation des données et du secret Sandbox pour reproduire cette contamination. Ce n'est pas une preuve d'accès à la production réelle. Les hôtes fixes Sandbox empêchent toujours de transformer ce scénario en achat Boxtal production. L'exigence d'isolation stricte reste néanmoins incomplète.

En complément, la lecture de `cancelLabel`, `labelDocument`, `refreshLabel`, `ensureSubscriptions` et `checkConnection` montre que « Coupé arrête tout appel » (`BOXTAL.md`, retour arrière) est trop absolu. Certaines fonctions vérifient le client, sans vérifier le mode. Définir une politique commune : arrêt des nouvelles créations, éventuel traitement des événements déjà attendus, lectures de diagnostic explicitement permises. Tester côté serveur les appels directs, pas seulement les boutons masqués. Ce constat complémentaire n'est pas compté comme un onzième test rouge.

### BX-R2 — notification perdue malgré le renvoi du webhook

`shipping.mjs:701–728` met à jour l'étiquette puis appelle `say` dans une opération séparée. Si l'insertion de notification échoue, le routeur renvoie 500 et ne marque pas l'événement traité : cette première partie est correcte. Mais au renvoi, l'état a déjà changé. `documents_at` n'est plus NULL ou `boxtal_id` est déjà renseigné ; le code ne tente plus l'insertion manquée. Le webhook finit en 200, sans notification.

Les tests injectent une panne uniquement sur `INSERT INTO notifications`, puis rétablissent D1. Résultat : **zéro** notification au lieu d'une, avec un événement finalement enregistré. BX-R2b confirme aussi un seul achat : le défaut est la perte d'information opérationnelle, pas un rachat sur ce chemin.

Le correctif B23 existant répare la notification de suivi via `trackingUpdate`, mais ne couvre pas les notifications de bordereau prêt/récupéré. Étendre l'invariant à tous les états concernés, y compris création, balayage et relève. L'intention doit survivre à une interruption, tandis que l'envoi Discord/Apple reste asynchrone et idempotent.

### BX-R3 — un événement ancien réactive une action incohérente

`applyTracking`, `shipping.mjs:583–620`, écrit sans condition l'état de l'étiquette et recalcule `final` depuis le dernier message reçu ; `trackingDateTime` n'ordonne pas cette écriture. Dans le test, la table `shipments` conserve « delivered » alors que `shipping_labels` revient à ANNOUNCED et que `labelView` autorise à nouveau l'annulation.

La correction doit résister à deux invocations concurrentes et à une lecture ancienne avant un lot plus récent. Un simple contrôle JavaScript avant l'UPDATE ne suffit pas. Définir aussi la politique pour date absente, dates égales, retour après livraison, échec de tentative puis reprise et annulation. Vérifier qu'un ancien état « en route » ne déclenche pas un e-mail tardif après livraison ; ce dernier cas est une extension de recette demandée, pas un résultat mesuré par BX-R3.

### BX-R4 — une lecture préalable n'est pas un verrou

`ensureSubscriptions`, `shipping.mjs:742–767`, fait GET puis POST pour chaque événement manquant. Le test suspend les deux réponses GET après leur lecture de la même liste vide, puis les libère : **deux DOCUMENT_CREATED et deux TRACKING_CHANGED** sont créés. Le test B16 existant ne couvre que des appels successifs.

Une coordination D1 doit identifier environnement/application/destination/type, représenter les résultats incertains et relire le fournisseur avant toute recréation. Ne pas supposer une clé d'idempotence non documentée par Boxtal. Vérifier les deux sens de perte de réponse et la reprise après expiration du bail.

Le filtre `status !== 'INACTIVE'` accepte également **SUSPENDED**, statut explicitement présent dans le schéma officiel. BX-R4b observe HTTP 200 avec deux événements annoncés mais **aucune souscription ACTIVE**. Réparer ou afficher un échec explicite. Coordonner aussi la rotation du secret : retrouver une souscription par URL ne démontre pas qu'elle utilise le secret actuellement installé dans le Worker.

### BX-R5 — ne pas transformer une réponse incomplète en prix certain

`parseQuote`, `boxtal.mjs:237–257`, convertit les balises absentes via `Number('')` et ne valide pas la devise. Les deux tests fournissent de petits documents XML incomplets/incompatibles ; ils ne prétendent pas que Boxtal les renvoie systématiquement.

Exiger des champs non vides, des nombres finis valides dans l'unité attendue, et EUR explicitement ou selon une garantie contractuelle vérifiée. Refuser toute réponse ambiguë. Le défaut concerne la **simulation de coût/marge STUDIO** ; les montants de checkout 75 €, 4,90 € et 8,50 € ne sont pas recalculés depuis ce parseur.

### BX-R6 — risque de répétition des alertes d'incident

`shipping.mjs:620` construit la référence de notification avec `trackingDateTime ?? now`. Le schéma officiel ne rend pas cette date obligatoire. Pour un même EXCEPTION sans date, le webhook puis deux actualisations espacées de dix minutes produisent **trois notifications `parcel_incident`**.

La relève automatique emprunte le même traitement. C'est une source de répétition métier distincte de l'ancienne cascade technique push toutes les 31 minutes. Une panne Apple/Discord peut aggraver l'accumulation, même si les protections anti-cascade historiques passent encore.

Utiliser une empreinte stable de l'événement ou de l'état fournisseur, sauvegardée transactionnellement. Une absence de date ne doit pas inventer une nouvelle occurrence. Prévoir comment reconnaître un véritable nouvel incident du même type après résolution.

### BX-R7 — une sauvegarde ancienne ne connaît pas les achats ultérieurs

`restoreDatabase`, `backup.mjs:85–100`, restaure les paramètres, dont le mode Sandbox, mais n'impose aucun rapprochement des expéditions. Le test copie une base contenant une commande payée sans étiquette, crée l'étiquette, restaure la copie dans une **nouvelle base locale vide**, puis réessaie. L'ancien identifiant externe n'existe pas dans cette copie ; une deuxième commande d'expédition est créée chez le simulateur.

**Ne pas confondre restauration et redéploiement.** Un simple redéploiement sur les mêmes D1/KV ne rembobine pas les achats. Le script de restauration actuel sert à un exercice local ; aucune restauration distante n'a été faite. Le risque apparaît si la copie restaurée devient la base active sans barrière de réconciliation.

Au minimum, désactiver les nouvelles créations après toute reprise de sauvegarde, marquer les commandes à rapprocher, puis demander une décision réauthentifiée et auditée avant remise en service. Si l'API ne permet pas une recherche fiable par identifiant externe, prévoir un rapprochement manuel dans Boxtal. Préserver les données d'origine ; ne pas contourner le problème par un nouveau UUID et une nouvelle tentative automatique.

## 2. Ce qui a résisté aux essais indépendants

Les tests verts ajoutés sont dans [`boxtal-integrity.test.mjs`](../tests/review/boxtal-integrity.test.mjs) et [`boxtal-migrations.test.mjs`](../tests/review/boxtal-migrations.test.mjs).

| Test | Preuve observée |
| --- | --- |
| BX-A1 | Réponse D1 perdue après réservation locale mais avant envoi : aucun achat, puis état incertain. Réponse D1 perdue après création fournisseur et commit local : huit reprises concurrentes retrouvent le même achat, sans second POST. |
| BX-A2 | Signature calculée séparément avec Node/OpenSSL sur JSON UTF-8 brut ; formats hexadécimal/base64/préfixé acceptés, altération refusée. Huit webhooks concurrents identiques : un événement, une étape et une notification. |
| BX-A3 | Migration 0011 vers 0012 sur base peuplée : lignes antérieures, passkey, inscription push avec 176 échecs et réception antérieure, cache VAPID et secrets de fixture conservés. Sauvegarde chiffrée/restaurée, même passkey réutilisable et dix codes de secours conservés. |
| BX-A4 | Erreur SQL tardive injectée pendant 0012 : rollback du lot, dump identique avant/après ; pas de demi-migration. |
| BX-A5 | Routes et hôtes du client initial exclusivement Sandbox ; Basic conforme, clés absentes des URL et erreurs exposées dans les cas testés. |
| BX-A6 | Vrai CLI Wrangler, exclusivement `--local`, ancienne base peuplée puis migration 0012 : douze migrations enregistrées, mode off, données conservées, seconde application sans effet. |

Les B01 à B23 existants restent **inchangés et verts**. Ils couvrent notamment concurrence d'achat, réponse fournisseur perdue, décision manuelle, signature, suivi, pause, quotas, données personnelles, notifications et droits STUDIO. Les nouveaux tests réutilisent le simulateur de transport, mais imposent des ordonnancements et pannes supplémentaires ; ils exécutent les routeurs et la base locale du projet. Ils ne certifient pas un appel réel Boxtal.

## 3. Contrat officiel Boxtal : établi, incertain, incompatible

Le site développeur est une application JavaScript. Ses documents officiels ont été lus via les réponses publiques du CMS utilisées par ce site, sans connexion ni secret. [Inventaire des sources et empreintes](qa/boxtal-review/official-contract-observations.json). Aucun document tiers complet n'est recopié dans Git.

| Sujet | Conclusion et niveau de preuve |
| --- | --- |
| Environnements / authentification | Le guide officiel confirme `api.boxtal.build`, des clés distinctes et l'authentification Basic ou Bearer. Le schéma OpenAPI déclare Bearer, mais le guide autorise explicitement Basic : le choix du client n'est donc pas une erreur démontrée. |
| Routes | Les routes v3.1 shipping-order, documents, tracking, subscription, content-category et v3.2 parcel-point-by-shipping-offer correspondent au schéma officiel ; enveloppe `content` et identifiant `content.id` cohérents. |
| Offres | CHRP-Chrono2ShopDirect et MONR-DomicileFrance figurent dans la liste officielle. **Chrono2ShopDirect y est réservé aux expéditeurs professionnels**. L'éligibilité du compte du fondateur reste à confirmer ; la présence d'une clé ne suffit pas. |
| Tarifs v1 | Le guide renvoie toujours vers v1 pour la cotation. La documentation v1 décrit une application API v1 ; l'acceptation des clés API v3 par v1 n'est pas établie. Le code réutilise les mêmes clés : recette Sandbox ou adaptation coordonnée nécessaire. |
| Webhooks | HMAC SHA-256 du corps JSON brut et en-tête `x-bxt-signature` confirmés. L'encodage exact du condensé n'est pas précisé dans les pages examinées ; hex/base64 restent à confronter à un vrai événement Sandbox. |
| Livraison des webhooks | Souscriptions limitées à l'application ; délai d'acquittement de deux secondes et réessais documentés sur 24 h. Une panne prolongée demande donc aussi une relève de secours fiable. |
| États | ACTIVE/INACTIVE/SUSPENDED sont documentés pour les souscriptions. `trackingDateTime` n'est pas requis dans le schéma, d'où la validité du cas BX-R6. |
| Relais | L'offre, la zone et l'opération ARRIVAL correspondent à l'API. Le champ supplémentaire `status=UNAVAILABLE` utilisé par le simulateur n'est pas décrit dans ParcelPointV2 : tester les fermetures et capacités réelles avant de prétendre les filtrer toutes. |
| Contrat fournisseur imparfait | Le schéma présente des incohérences internes, dont `country` requis mais `countryIsoCode` décrit, et `Shipment.content` requis sans propriété correspondante. Ne pas déclarer la requête invalide sur ce seul schéma ; obtenir une réponse Sandbox de référence et faire confirmer ces écarts. |

Sources primaires : [authentification](https://developer.boxtal.com/fr/fr/apiv3/guide/auth-api-v3), [Sandbox](https://developer.boxtal.com/fr/fr/apiv3/guide/sandbox-api-v3), [souscriptions](https://developer.boxtal.com/fr/fr/apiv3/guide/subscriptions-api-v3), [devis](https://developer.boxtal.com/fr/fr/apiv3/guide/quote-api-v3), [offres](https://developer.boxtal.com/fr/fr/apiv3/guide/list-shipping-offer-code-api-v3), [points de proximité](https://developer.boxtal.com/fr/fr/apiv3/guide/list-proximity-points-api-v3), [capacité de service](https://developer.boxtal.com/fr/fr/apiv3/guide/service-level-api-v3). Routes et schémas : liens CMS dans le manifeste des preuves.

**Non vérifiés réellement :** clés du compte, cotation v1 avec ces clés, acceptation d'une commande d'expédition, format effectif de signature, documents PDF réels, éligibilité commerciale, tarifs nationaux et réception de notifications issues de Boxtal sur l'iPhone. Aucun appel authentifié au Sandbox ni à la production n'a été émis durant cet audit.

## 4. Boutique, confidentialité et environnement existant

### Parcours et tarifs

Les ajouts v1.6 sont structurellement compatibles avec le client actuel : les champs optionnels n'empêchent pas la sélection en liste. Mais ce client ne restitue pas encore tous les champs cartographiques ; aucun composant carte ne devient fonctionnel par le seul ajout serveur. Le [plan de carte indépendant](CARTE-RELAIS-PROPOSITION-WORK.md) décrit le raccordement à réaliser après stabilisation.

Le contrôle serveur du relais repose sur un cache : recherche 6 h, point accepté s'il a été vu depuis moins de 24 h. C'est une validation de fraîcheur selon cette politique, **pas une interrogation instantanée du transporteur au paiement**. Une fermeture récente doit produire une résolution explicite au moment de créer l'étiquette, sans substitution silencieuse du relais.

Les tests conservent le hoodie à **75 €**, les tarifs client à **4,90 € / 8,50 €** et les totaux serveur à **79,90 € / 83,50 €**. Les tarifs fournisseur restent distincts et provisoires. La boutique affiche encore **Colissimo à domicile** (`public/store/checkout.js:145`, catalogue) alors que l'offre Sandbox sélectionnée par défaut est Mondial Relay Domicile France. Harmoniser le transporteur réellement proposé dans le contrat et les textes avant toute recette client concluante ; ne pas changer le prix sans accord.

Autre écart de configuration : migration 0012, colis par défaut **1 kg, 35 × 28 × 6 cm**, alors que le fondateur a déclaré un sachet **55 × 45 cm**, environ **711/821/872 g** selon la taille et une épaisseur **10 cm seulement estimative**. Ne pas présenter les valeurs par défaut comme ses mesures. Confirmer le colis final dans STUDIO avant d'interpréter une simulation de coût. Aucun inventaire actif n'a été modifié par Work.

### Migration, clés et accès

0012 ajoute quatre tables, leurs index et onze réglages ; le mode démarre à **off**. Les essais BX-A3/A4/A6 confirment la conservation locale et l'application transactionnelle. Le registre Wrangler empêche une réapplication ; le fichier SQL brut n'a pas à être réexécuté manuellement.

Une mise à jour utilisant les mêmes liaisons ne prévoit aucune suppression D1/KV, régénération VAPID ou réinscription iPhone. La migration n'écrit pas dans les tables de passkeys et d'abonnements push. La sauvegarde copie les tables d'expédition et d'événements ; les caches relais et jetons VAPID restent exclus des données sauvegardées selon leur politique. **La réserve BX-R7 concerne l'activation d'une sauvegarde ancienne, pas la conservation lors d'un simple redéploiement.**

Les secrets de fixture sont restés identiques et les contrôles d'accès STUDIO passent, y compris réauthentification et récupération. Ce sont des authentificateurs logiciels : aucune nouvelle validation physique Face ID n'a été faite. Aucun secret, export de données ou état de ressources du compte réel n'a été consulté.

### Données personnelles et notifications

L'expéditeur est chiffré, les coordonnées nécessaires sont envoyées au transporteur côté serveur, et les messages Discord/Apple examinés ne recopient pas nom, adresse, e-mail ou téléphone du client. Les scénarios historiques de panne simultanée Discord/Apple, de rapport quotidien et de conservation des inscriptions restent verts. BX-R2 et BX-R6 empêchent toutefois de conclure que les **nouveaux événements Boxtal** sont tous livrés une seule fois.

Les liens de suivi ne sont pas anonymes par nature : l'exemple officiel Mondial Relay contient un numéro et un code postal. Le code conserve ces liens dans les données de suivi ; il faut les classer comme données liées à une commande, restreindre leur accès et leur durée de conservation. Le filtre de domaine HTTPS ne constitue pas une anonymisation. Aucune fuite réelle de ces liens vers Discord n'a été démontrée dans cet audit.

Durcissements complémentaires proposés : refuser explicitement les redirections HTTP inattendues du client Boxtal ; borner la lecture des corps en flux. Les limites actuelles de 64 Kio pour le webhook et 512 Kio pour une réponse sont contrôlées après leur lecture en mémoire. Les hôtes initiaux sont vérifiés par BX-A5, pas toute chaîne de redirection possible. Aucun test de saturation distant n'a été effectué.

## 5. Tests, builds, npm et limites gratuites

Exécution locale : **Linux, Node 24.22.3, npm 11.19.1**. [Journaux et résultats](qa/boxtal-review/README.md). Les transports Boxtal, Stripe, Apple, Discord et e-mail des tests sont simulés ; bases éphémères locales.

| Suite | Résultat |
| --- | --- |
| Backend/STUDIO, dont B01–B23 | 157 / 157 |
| Frontend | 74 / 74 |
| Inventaire historique / intégration | 16 / 16 et 13 / 13 |
| Reviews générale / v1.3 / v1.4 / risques | 4 / 4, 2 / 2, 6 / 6, 1 / 1 |
| Push 1 / 2 / 3 / Apple | 15 / 15, 10 / 10, 5 / 5, 3 / 3 |
| D1 strict | 1 / 1 ; 300 clients et 130 réponses webhook vérifiées |
| WebAuthn bibliothèque, suite supplémentaire | 25 / 25 |
| **Total des tests existants** | **332 / 332** |
| Nouveaux contrôles BX-A1 à A6 | **6 / 6** |
| Nouveaux critères BX-R | **0 / 10 — dix échecs reproduits** |
| Contrôles commerciaux, séparément | **13 / 13** |

**Total exécuté : 348 tests, 338 réussis et 10 échoués ; plus 13 contrôles commerciaux réussis.** Aucun ancien test, simulateur ou assertion historique modifié. Les nouveaux tests rouges ne sont pas encore intégrés dans les scripts npm communs : Claude doit les reprendre avec les corrections, et non les omettre de la décision finale.

Compilations boutique ordinaire, boutique TEST, STUDIO, Worker `--dry-run` et Pages Functions : **réussies**. Audits npm complet et `--omit=dev` : **0 vulnérabilité chacun**, sans modification de package/lock. Contrôle de taille gratuit réussi : Worker + STUDIO **1 152,95 Kio / 223,86 Kio gzip**, fonctions Pages **160 Kio**, aucun `nodejs_compat` ajouté.

### Windows et transport D1

Les journaux complets des jobs [Windows](https://github.com/Ryaax93/sayless/actions/runs/46202157734/job/141156576442) et [Ubuntu](https://github.com/Ryaax93/sayless/actions/runs/46202157734/job/141156576726) ont été lus et rattachés au SHA exact. Les 332 tests existants, 13 contrôles commerciaux, builds et audits y réussissent. **Aucune occurrence de `fetch failed`** dans ces deux journaux ni dans nos exécutions locales retenues.

Ce n'est pas une nouvelle exécution sur le PC du fondateur et cela ne prouve pas la disparition universelle de son ancien problème de transport. Les **16 nouveaux tests Work n'ont été exécutés que sous Linux** ; leur passage Windows reste à faire. Le contrôle D1 strict vérifie chaque réponse webhook et ne déduit pas le succès du seul stock final. Aucun réessai supplémentaire n'a été ajouté pour cacher des erreurs.

### Cloudflare Free

Les plafonds officiels vérifiés sont notamment 50 sous-requêtes externes et 50 appels D1 par invocation Free ; un `batch()` D1 compte comme un appel pour ce dernier plafond. B17 observe dix appels D1 et aucun appel externe pour son webhook ; B12 couvre une heure simulée avec relève budgétée. Les enveloppes de trois colis par relève et les caches restent cohérents avec ces scénarios. Ce n'est pas une mesure de consommation du compte réel.

La documentation Workers actuelle indique **10 ms CPU** en Free pour HTTP et Cron, **128 Mo** de mémoire, **100 000 requêtes/jour**, **64 Mio** de script. La mention « 3 Mo compressés » de BOXTAL.md est à actualiser ; le contrôle du dépôt utilise déjà la limite actuelle. D1 Free reste limité à 500 Mo par base, 5 Go par compte et sept jours de Time Travel. Les quotas de lignes lues/écrites et de KV doivent être suivis lors de la recette.

**Le temps CPU hébergé et l'acquittement webhook sous deux secondes ne sont pas prouvés par des tests locaux.** Relever ces métriques après correction et autorisation TEST, sans activer automatiquement un plan payant. Sources : [Workers](https://developers.cloudflare.com/workers/platform/limits/), [D1](https://developers.cloudflare.com/d1/platform/limits/).

## 6. Conditions de réexamen du verdict

1. Corriger BX-R1 à BX-R7 dans le périmètre Claude ; conserver les objectifs des dix assertions indépendantes.
2. Passer toutes les suites, y compris les nouveaux tests, sous Linux et Windows ; conserver les preuves des cas concurrentiels et de restauration.
3. Mettre à jour les garanties documentées, en particulier mode Coupé, reprise D1, souscriptions, tarifs et sauvegarde.
4. Préparer une recette Boxtal strictement Sandbox, autorisée séparément : authentification, cotation v1, offre éligible, vrai relais, événement signé, délai ACK, document, reprise, suivi, notifications et CPU.

La recette externe sert à lever les incertitudes du fournisseur ; elle ne doit pas servir à découvrir à nouveau les défauts déjà reproduits localement. [Transmission détaillée et commandes PowerShell](HANDOFF-BOXTAL-WORK.md).
