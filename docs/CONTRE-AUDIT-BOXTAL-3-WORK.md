# SAYLESS — troisième contre-audit indépendant Boxtal

**3 décembre 2026 — Work. Commit exclusivement audité : `f4440d604d618644dca7b81183e6e6b39ec69e37`.** Branche de livraison : `work/audit-boxtal-3-f4440d6`, créée depuis ce SHA. Aucun correctif applicatif : cette livraison contient uniquement des tests et la documentation de l’audit.

## Verdict : NO GO pour le Bloc C sur Cloudflare TEST

**BX2-R1 et BX2-R2 sont corrigés sur leurs reproductions originales. Les 22 contrôles Work passent sans modification.** Cependant, trois nouveaux cas échouent : absence KV périmée après restauration/rejeu, écriture tardive d’une décision qui efface la preuve d’un achat plus récent, et recréation d’abonnements déjà confirmés lorsque la liste distante les omet. Ils empêchent de valider la connexion Boxtal Sandbox avec les garanties annoncées.

Ce verdict porte sur **f4440d6**, pas sur les anciens commits. Aucun achat réel ni incident hébergé n’est constaté par ces reproductions : les fournisseurs sont simulés. Le client reste limité au Sandbox. Une mise à jour laissant Boxtal coupé ne constituerait pas une recette du Bloc C. Aucune autorisation de production ou de déploiement n’est donnée.

## Sources et méthode

- [Dernier audit Work, 43976e5](https://github.com/Ryaax93/sayless/blob/43976e548f5a70ac494b52bdc720053298d011a9/docs/CONTRE-AUDIT-BOXTAL-2-WORK.md), [corrections de Claude](https://github.com/Ryaax93/sayless/pull/1#issuecomment-7264684256), [complément Windows/BC11](https://github.com/Ryaax93/sayless/pull/1#issuecomment-7265450172), [validation du fondateur](https://github.com/Ryaax93/sayless/pull/1#issuecomment-7282850396), rapport `CORRECTIONS-BOXTAL-2-CLAUDE.md`, code et diff intégral des corrections examinés.
- Empreintes des anciens fichiers Work, de l’aide Boxtal, du simulateur et du verrou comparées à 43976e5 : identiques. Seule différence dans `tests/backend/helpers.mjs` : ajout de 0014 à la liste des migrations ; le limiteur n’a pas changé. [Preuve](qa/boxtal-review-3/unchanged-tests.json).
- Installation par `npm ci --ignore-scripts --no-audit --no-fund`. Exécution indépendante sous Linux, Node **24.22.3**, npm **11.19.1**, Miniflare **5.20261123.1-beta**, Wrangler **4.168.0**. Le projet cible Node 26 : sa validation Windows/Linux est également examinée dans la CI, sans prétendre avoir exécuté Windows ici.
- D1 locale/workerd réel ; routeurs, transactions et cryptographie applicative réels ; transports Boxtal/Stripe/notifications simulés. Les cas KV ajoutent explicitement des vues périmées et des écritures retardées : ils ne prétendent pas mesurer la propagation du service hébergé.
- Journal Windows fourni analysé, mais non republié : chemins personnels exclus. [Synthèse et empreinte](qa/boxtal-review-3/founder-windows.json). Journaux des deux jobs de la [CI 46329017262](https://github.com/Ryaax93/sayless/actions/runs/46329017262) lus : SHA, 368 tests, builds et audits historiques confirmés. [Synthèse](qa/boxtal-review-3/external-validations.json).

## Résultats

| Suite exécutée localement | Réussis / tests |
| --- | ---: |
| Frontend | 74 / 74 |
| Inventaire | 16 / 16 |
| Backend/STUDIO, dont BC10–BC14, t01 et t02 | 171 / 171 |
| Intégration boutique/backend | 13 / 13 |
| Revues historique, v1.3, v1.4 et risque e-mail | 4 / 4 ; 2 / 2 ; 6 / 6 ; 1 / 1 |
| Push 1, 2, 3 et Apple | 15 / 15 ; 10 / 10 ; 5 / 5 ; 3 / 3 |
| Anciens contrôles Boxtal Work | **16 / 16 + 6 / 6** |
| Transport D1 strict | 1 / 1 |
| SimpleWebAuthn activé | 25 / 25 |
| **Total existant** | **368 / 368** |
| Vérifications commerciales, hors `node:test` | **13 / 13** |
| Nouveaux contrôles BX3-A1 à A5 | **5 / 5** |
| Nouveaux critères BX3-R1 à R3 | **0 / 3** |

Total distinct : **373 réussites / 376 tests**, trois échecs métier reproductibles, aucun test ignoré ou annulé. Les 25 WebAuthn sont inclus dans les 368. Les répétitions ne gonflent pas ce total. [Résultats structurés](qa/boxtal-review-3/results.json).

Compilations boutique ordinaire, boutique TEST fermée, STUDIO, Worker TEST en `--dry-run` et fonctions Pages : **réussies**. Bundles : **1 183 Kio** Worker, **163 Kio** Pages, sans `nodejs_compat`. Aucun déploiement.

### Audit npm : écart avec la validation précédente

À ce nouvel examen, `npm audit --json` retourne **3 entrées élevées, 0 critique** : `ws@8.21.0`, puis `miniflare` et `wrangler` par propagation. Il s’agit d’**une même vulnérabilité sous-jacente**, [GHSA-37g9-w4hg-h9qr](https://github.com/websockets/ws/security/advisories/GHSA-37g9-w4hg-h9qr), concernant l’épuisement mémoire par réponses WebSocket Pong automatiques. La version corrigée de la branche 8 est 8.23.0. [Résultat npm complet](qa/boxtal-review-3/npm-audit.json).

`npm audit --omit=dev --json` : **0 vulnérabilité** ([résultat](qa/boxtal-review-3/npm-audit-production.json)). L’arbre installé place `ws` sous Miniflare ; cette chaîne est utilisée par le banc/outillage, pas importée par l’application déployable. Aucune exploitation ni exposition du serveur local n’a été tentée. L’impact ne doit donc pas être présenté comme une faille Boxtal du Worker hébergé.

La CI du 30 novembre et le journal Windows indiquaient bien zéro ; le verrou est inchangé. La cause historique exacte du différentiel de résultats npm n’est pas établie. Ne pas réutiliser aujourd’hui l’affirmation « zéro vulnérabilité » pour l’audit complet. À coordonner : mise à jour compatible de l’outillage ou remplacement ciblé de `ws`, avec régénération du verrou et tests. **Aucun `audit fix --force`, déclassement artificiel ni changement de dépendance pendant cet audit.** Les trois défauts métier ci-dessous suffisent au NO GO, indépendamment de ce point d’outillage.

## Corrections précédentes vérifiées

| Point | Constat indépendant sur f4440d6 |
| --- | --- |
| BX2-R1 : commande impayée dans la copie, payée ensuite | Reproduction originale : `pending → paid`, `result=held`, **un seul achat simulé**. Toutes les commandes présentes dans la copie reçoivent une retenue ; l’INSERT de réservation la vérifie atomiquement. |
| BX2-R2 : ancien propriétaire au bail expiré | Reproduction originale : réponses **409 et 200**, **deux abonnements distants**, deux lignes D1. L’UPDATE conditionnel de tentative est contrôlé avant le POST ; le résultat est rattaché à `attempt_id`. |
| Réponse d’abonnement perdue, liste retardée | BC10 conserve la tentative incertaine, refuse la reprise automatique, attend la quarantaine puis une confirmation, ou adopte l’abonnement retrouvé. Ce cas passe ; il ne couvre pas BX3-R3. |
| Sauvegarde antérieure à 0012, restaurations répétées | BC11 passe ; table de retenue créée si absente, décisions remises en attente lors d’une nouvelle restauration. |
| Écriture KV partielle | BX3-A2 : deuxième clé refusée, zéro achat ; après rétablissement, huit demandes concurrentes donnent un seul achat simulé. |
| Environnement absent | BC13 et BX3-A4 : absent, nul, vide, inconnu ou production refusés aux entrées déployées, sans appel Boxtal. |

Ces corrections sont acquises. Les nouvelles anomalies étendent les scénarios ; elles ne réouvrent pas artificiellement les anciennes assertions.

## BX3-R1 — une absence KV périmée autorise un deuxième bordereau

**Priorité haute.** [Lecture du registre et contrôle](https://github.com/Ryaax93/sayless/blob/f4440d604d618644dca7b81183e6e6b39ec69e37/backend/src/shipping.mjs#L407). Une valeur `null` est interprétée comme aucune tentative. Le registre n’offre aucune preuve de fraîcheur de cette absence.

Reproduction : copie sans commande ; paiement du lien V1 simulé ; premier bordereau accepté ; restauration de la copie ; rejeu du même paiement, qui recrée la commande sous un autre identifiant. La nouvelle clé commande est réellement absente. La lecture de la clé vente Stripe renvoie le cache négatif d’un autre point de présence, alors que le stockage central contient la première tentative. Toutes les écritures restent possibles.

**Observé :** `result=created`, `staleReads=1`, **deux achats fournisseur**, zéro retenue puisque la commande n’était pas dans la copie. **Attendu :** aucun second achat tant que l’historique n’est pas rapproché. `ENVIRONMENT=staging` et liaison KV présents ; aucune désactivation du registre obligatoire.

Le comportement de cache injecté est documenté par [Cloudflare KV](https://developers.cloudflare.com/kv/concepts/how-kv-works/) : les absences sont aussi mises en cache, la propagation peut dépasser 60 secondes et la visibilité immédiate locale n’est pas garantie. La phrase « 60 s au plus » du protocole Time Travel est donc incorrecte. Attendre deux minutes peut réduire le risque ; cela ne prouve pas une absence d’achat.

Correction attendue : traiter l’absence KV comme insuffisante après un retour arrière, y compris pour les ventes absentes de la copie. Prévoir un rapprochement durable couvrant les ventes rejouées ou une coordination à cohérence forte hors de la base restaurée. Un simple `get` supplémentaire, une attente fixe ou un registre append-only encore lu par cache négatif ne suffisent pas seuls. Le choix technique appartient à Claude, à valider avant implémentation.

## BX3-R2 — une décision tardive écrase la preuve de l’achat récent

**Priorité haute, indépendante de la cohérence éventuelle.** [`decideLabel`](https://github.com/Ryaax93/sayless/blob/f4440d604d618644dca7b81183e6e6b39ec69e37/backend/src/shipping.mjs#L633) libère la tentative dans D1 avant `settle()`, qui réécrit les deux clés KV avec l’ancien identifiant. Ces écritures n’ont ni condition de génération ni exclusion avec une nouvelle demande.

Reproduction :

1. Première tentative : panne réseau avant création chez le fournisseur, donc zéro achat ; état incertain.
2. Le fondateur confirme correctement « absent ». D1 passe à `failed` ; l’écriture KV de cette décision est retardée.
3. Prendre une copie D1 à cet instant. Une autre demande authentifiée peut déjà créer un bordereau : premier achat réel **du simulateur**, nouvelles références écrites dans KV.
4. L’ancienne décision termine ensuite ses écritures et remplace ces références par l’ancienne tentative échouée.
5. Attendre plus de deux minutes dans l’horloge du test, puis ramener D1 à la copie précédente comme BC12/Time Travel, sans passer par `restoreDatabase`. Demander à nouveau un bordereau.

**Observé :** registre pointant vers l’ancienne tentative, preuve de la plus récente perdue, `result=created`, **deux achats fournisseur**. **Attendu :** un seul. Le modèle KV est ici immédiatement cohérent ; tous les PUT réussissent, espacés de plus d’une seconde dans l’horloge. Une meilleure propagation ne corrige donc pas ce défaut. La décision humaine n’est pas mensongère : aucun premier envoi n’existait à sa confirmation.

Correction attendue : préserver les preuves par tentative et empêcher une décision ancienne de rendre autoritaire une référence obsolète. Une phase de décision doit rester bloquante jusqu’à la finalisation durable de sa preuve ; la coordination doit couvrir deux invocations. Une simple vérification D1 suivie d’un PUT mutable laisse une fenêtre entre les deux. Vérifier également l’échec du PUT de décision, actuellement ignoré par `settle`, et la reprise après interruption de cette phase.

## BX3-R3 — une liste retardée recrée les abonnements confirmés

**Priorité moyenne, bloque la garantie de coordination.** [`ensureSubscriptions`](https://github.com/Ryaax93/sayless/blob/f4440d604d618644dca7b81183e6e6b39ec69e37/backend/src/shipping.mjs#L1036).

Premier appel : deux abonnements créés et confirmés, D1 conserve leurs identifiants en `active`, `attempt_id=NULL`. Lors d’un second appel authentifié, les deux GET de liste omettent temporairement ces abonnements. Le cas `missing` ne protège que `attempt_id` ou `state=uncertain` ; il peut reprendre les lignes `active`, enregistrer de nouvelles tentatives et effectuer deux POST.

**Observé : HTTP 200, `created=2`, quatre abonnements distants, anciens abonnements toujours présents.** Aucun consentement d’absence, aucune perte de la première réponse, aucune expiration de bail nécessaire. **Attendu :** conserver la preuve locale et bloquer/rapprocher, sans recréation automatique.

Il n’est pas démontré que Boxtal produise ce retard sur le compte réel. En revanche, la correction annonce explicitement ne pas supposer sa liste toujours à jour ; le chemin examiné dépend encore de cette hypothèse. Le défaut d’unicité est reproduit ; un doublon d’e-mail client n’est pas affirmé par ce test.

Correction attendue : appliquer la prudence aussi aux identifiants déjà confirmés et aux historiques restaurés. Une disparition de la liste doit déclencher rapprochement/confirmation, pas annuler une preuve positive. Ne pas résoudre le problème seulement par une troisième lecture identique. Tester liste partielle, état suspendu, changement de secret, observation concurrente et réponse tardive.

Les trois tests sont livrés dans [boxtal-third-open-issues.test.mjs](../tests/review/boxtal-third-open-issues.test.mjs), avec assertions de comportement attendu volontairement rouges. **Même diagnostic avec limiteur 16 et sans limiteur.** Aucune assertion ancienne n’a été affaiblie.

## Migrations, sauvegardes, sessions et Face ID

Migrations 0012–0014 rejouées par les suites, dont le vrai CLI Wrangler **local**, seconde application sans effet et rollback sur collision. 0014 ajoute deux colonnes de tentative et `shipping_restore_holds`. Elle ne change pas les données anciennes ni les paramètres secrets. Elle **préserve** un `boxtal_mode=sandbox` préexistant ; elle ne force pas `off`.

BX3-A1 migre une base 0013 peuplée : anciennes valeurs, sessions, codes de secours, authentificateur logiciel, abonnement push, compteurs, réception et cache VAPID conservés. Réauthentification après migration, chiffrement puis restauration de copie et connexion avec la même passkey logicielle réussissent. Ce n’est pas un nouveau test du capteur Face ID de l’iPhone.

BX3-A3 vérifie la rotation quotidienne : les clés `ledger/` restent intactes, ne sont ni supprimées par la rotation des copies ni exposées dans leur liste. **Elles ne font toutefois pas partie du dump D1 chiffré.** La protection dépend donc du maintien du namespace KV lui-même ; sa perte/remplacement par un namespace vide ne doit jamais être interprété comme une absence d’envois. C’est une conséquence du défaut BX3-R1.

Un redéploiement sur les mêmes liaisons ne rembobine pas D1/KV et ne régénère pas les clés. Les scripts de configuration et déploiement, origine/RP ID et gestion d’authentification n’ont pas changé dans ce correctif. Aucune inspection du compte hébergé n’a eu lieu : conserver puis vérifier les identifiants de D1/KV, les noms de secrets et l’origine STUDIO avant une future mise à jour reste nécessaire.

**Time Travel est différent.** Il restaure aussi les révocations, sessions, codes de secours consommés, réglages et états d’envoi. Le protocole reconnaît correctement ces risques, propose maintenance hors D1 puis rapprochement. Ses garanties automatiques pour bordereaux/abonnements sont toutefois réfutées ci-dessus. Il faut remplacer la garantie de propagation en 60 secondes et renforcer le rapprochement des accès et ventes avant réouverture. Aucun Time Travel effectué ici.

## BC11, .gitattributes et D1 Windows

**Accord de Work sur `.gitattributes` dans cette version.** BC11 ne normalise que les fins de ligne avant l’égalité du SQL ; colonnes, types, clés et texte des CHECK restent comparés. Il applique réellement 0014 en LF puis CRLF et compare aussi les PRAGMA. Il corrige une différence de représentation, sans supprimer une contrainte métier.

BX3-A5 extrait l’index f4440d6 avec `core.autocrlf=true` : **333 fichiers texte et 20 binaires identiques octet par octet**, aucun texte CRLF. Les exclusions binaires sont adaptées aux ressources présentes. La valeur de `core.autocrlf` dépend de l’installation Git : « toujours vraie par défaut sous Windows » serait une généralisation, sans incidence sur l’intérêt d’expliciter `eol=lf`.

Le limiteur se trouve uniquement dans le banc de test ; aucune référence à ses variables/enveloppes dans le code déployable ni les bundles inspectés. BX2-A3 confirme 64 appels pour 64 demandes, une exception rendue telle quelle, aucun retry, créneaux libérés. Sans limiteur : les six tests BX2 et D1-W1 passent ; pic réel **300** opérations, **26 checkouts acceptés, 274 retenus, 130 webhooks HTTP 200**, zéro erreur de transport. Les trois nouveaux défauts restent reproductibles sans limiteur. Le guichet change l’ordonnancement local, pas les transactions métier ; il ne les dissimule pas dans ces cas.

Le journal du fondateur et les jobs Linux/Windows corroborent la disparition des erreurs locales à ce SHA. Les huit nouveaux tests n’ont été exécutés que sous Linux. Il reste à les rejouer sous Windows après livraison ; les anciennes CI ne peuvent pas servir de preuve pour ces nouveaux scénarios.

## Sécurité, données, notifications et gratuité

- **Sandbox** : hôtes d’achat constants `api.boxtal.build` et devis `test.envoimoinscher.com`, redirections refusées, Basic en en-tête, pas de clé de production utilisée. Les entrées déployées refusent un ENVIRONMENT manquant ; le client appelé directement conserve le régime local des anciens bancs. Une mauvaise liaison D1 d’infrastructure ne peut pas être détectée par son seul nom logique : vérifier les identifiants TEST reste nécessaire.
- **Étiquettes et suivi** : récupération du PDF sous session/réauthentification, lien HTTPS Boxtal validé, URL non stockée et ouverture avec `noopener noreferrer`. Les liens de suivi sont limités aux hôtes autorisés mais restent des données liées aux commandes, conservées dans D1 et les copies. La proposition de purge à 90 jours et de modification du journal n’est pas implémentée ni approuvée implicitement ici. Recette avec données fictives uniquement.
- **Notifications** : les suites des transitions transactionnelles, webhooks répétés, panne D1, incidents répétés, rapport quotidien et Apple/Discord passent. BX2-A4 rejoué : 12 événements concurrents, une notification par effet, une intention d’e-mail d’expédition, statut final conservé. Aucune nouvelle confirmation de réception physique iPhone ou Discord pendant cet audit.
- **Contrat externe** : routes et HMAC ne sont pas modifiés par ces corrections ; anciens tests indépendants rejoués. La compatibilité des clés v3 avec le devis v1 reste explicitement une hypothèse ; clés v1 dédiées désormais possibles. Les offres, vrais relais, documents et délais de webhook restent à vérifier sur le compte Sandbox après autorisation. Le libellé Colissimo/Mondial Relay reste à coordonner avant ouverture client ; aucun prix ou texte commercial modifié ici.
- **Limites Cloudflare consultées** : [Workers](https://developers.cloudflare.com/workers/platform/limits/) Free : 10 ms CPU HTTP/cron, 100 000 requêtes/jour, 50 sous-requêtes externes, 128 Mo ; [D1](https://developers.cloudflare.com/d1/platform/limits/) : 50 requêtes/invocation, batch compté comme un appel ; [volumes D1](https://developers.cloudflare.com/d1/platform/pricing/) : 5 millions de lignes lues et 100 000 écrites/jour. [KV](https://developers.cloudflare.com/kv/platform/limits/) : 1 000 écritures/jour, une écriture/seconde par clé, 1 Go. Le registre consomme normalement deux écritures par tentative de commande, et deux par décision ; les reprises comptent aussi.
- **Portée de la validation gratuite** : tailles et budgets des suites passent. CPU hébergé, volumes quotidiens réels et propagation KV non mesurés. Un refus de quota doit bloquer sûrement ; BX3-A2 couvre une écriture refusée, sans mesurer le quota réel. La limite d’une écriture/seconde n’est pas un mécanisme d’exclusion fiable et ne corrige pas BX3-R2.

## Suite recommandée

Transmettre à Claude les trois reproductions et critères de correction, le point npm et les corrections documentaires. Rejouer sans changement les 22 critères acquis, les huit nouveaux et la suite complète sur le prochain SHA. Exiger une explication du protocole de cohérence, pas seulement des tests verts. Le [document de transmission](HANDOFF-BOXTAL-3-WORK.md) donne les commandes PowerShell et la recette hébergée à autoriser ultérieurement.

**Aucun achat Boxtal, déploiement, fusion, dépense, changement de secret, de main, de v2, des branches de Claude, du domaine ou de la boutique publique pendant cet audit.**
