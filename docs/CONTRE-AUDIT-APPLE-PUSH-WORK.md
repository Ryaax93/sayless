# Contre-audit du correctif Apple Push — Work, 28 novembre 2026

## Verdict : GO pour la mise à jour Cloudflare TEST

Commit examiné : **`c8e9a33ea5573b423f145db1b2b4feb01281dd0d`**. [Demande de Claude lue intégralement](https://github.com/Ryaax93/sayless/pull/1#issuecomment-7242849744). Le commit comprend le code `9f35e0c` et sa documentation, après intégration de la livraison Work `402b1ff`.

**Aucune anomalie bloquante détectée dans ce contre-audit ciblé.** Le retrait de Topic est effectif sur le chemin commun aux envois manuels et automatiques. Les deux critères P3-R1a et P3-R1b passent avec leurs assertions d'origine. Les nouvelles gardes SQL couvrent l'écriture de la santé et celle de l'incident, sans remplacer l'historique réel de chaque message.

La réserve P3-R1 du troisième audit est levée pour les scénarios examinés. Le code est prêt pour une **recette sur Cloudflare TEST**, qui doit confirmer l'acceptation Apple puis la réception sur l'iPhone. Ce verdict ne certifie pas cette réception avant essai et ne constitue pas une autorisation de production ou de fusion. Work n'a rien déployé.

## 1. Topic supprimé ; autres protections conservées

`backend/src/push.mjs:258` définit `pushHeaders` ; l'unique appel au transport de `sendToDevice` l'utilise. Le bouton STUDIO appelle `sendToDevices` ; le consommateur de l'outbox passe par `pushSender`, puis le même `sendToDevices`. La recherche dans `backend/`, `ops/`, `functions/` et `studio/` ne révèle aucun autre chemin construisant un en-tête Topic. Le retrait vaut également pour les réessais.

| Élément | Vérification |
| --- | --- |
| `Topic` | Absent, vérification insensible à la casse sur des objets `Request` construits avec les options réellement transmises au transport simulé |
| `Authorization` | VAPID, même clé publique, signature ES256 vérifiée indépendamment avec Node/OpenSSL, audience, sujet et expiration contrôlés |
| `TTL` | `86400`, conservé |
| `Content-Encoding` | `aes128gcm`, conservé |
| `Content-Type` | `application/octet-stream`, conservé |
| `Urgency` | `high` pour une alerte critique, `normal` sinon |
| Méthode, délai, chiffrement | POST et délai de 8 secondes conservés ; charges déchiffrées indépendamment et taille contrôlée |

Le test Claude N27 couvre le bouton manuel et trente types automatiques. Le nouveau test Work AP-A1 vérifie onze requêtes simulées vers deux appareils : essai manuel, deux commandes du même type, véritable fonction de rapport quotidien à 10 h Paris (une seule notification créée), échec temporaire puis reprise. Chaque charge est déchiffrée avec Node/OpenSSL, sans réutiliser les fonctions de déchiffrement du produit. Aucun fournisseur réel n'est appelé.

### Ce qui est établi sur BadWebPushTopic

Le fondateur rapporte un refus réel `400 BadWebPushTopic` sur `d05cf65`. L'ancien code envoyait `push_test`, neuf caractères, pour l'essai. Apple documente Topic comme **facultatif** et la RFC 8030 le réserve au remplacement des messages non encore remis. Le supprimer est donc un correctif adapté, sans nécessité de changer VAPID ou de reconstruire l'abonnement.

Le décodage base64url strict par Apple reste une **hypothèse**, pas une règle démontrée par cette simulation. L'alphabet et la limite de 32 caractères sont documentés ; l'exigence de décodage et les bits de remplissage ne le sont pas dans les sources examinées. **Remarque documentaire non bloquante pour Claude :** remplacer « 8 refusés à coup sûr » par « 8 incompatibles avec l'hypothèse d'un décodage base64url ». Le test N27 simule cette hypothèse ; il ne prouve pas le comportement de tous les services Apple.

L'absence de Topic évite le remplacement dans la file du fournisseur. Le `tag` par type du service worker reste inchangé : les cartes visibles peuvent encore se remplacer à l'écran. Deux messages livrés et deux entrées d'historique ne signifient donc pas deux cartes simultanément visibles sur l'écran verrouillé.

Sources primaires : [Apple — en-têtes et erreurs Web Push](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers), [RFC 8030 §5.4](https://www.rfc-editor.org/rfc/rfc8030.html#section-5.4), vérifiées le 28 novembre 2026.

## 2. P3-R1a et P3-R1b : critères inchangés, réussis

Le diff `402b1ff..c8e9a33` est vide pour `tests/review/` et les preuves historiques. SHA-256 inchangé du fichier contenant les deux tests rouges :

`5c27f7deda2c18c9ebba2958f76d579af6235e56edb7619cbf0b703aa40d51ce`

| Scénario | Résultat local observé |
| --- | --- |
| P3-R1a — ancien 403 automatique après un essai 201 reçu | Appareil 201, canal `ok`, Santé `ok`, aucun incident ouvert |
| P3-R1b — ancien succès manuel après un nouveau refus avant le lot de rétablissement | Appareil 403, canal `failing`, incident conservé |
| AP-A2 — variante supplémentaire, succès **automatique** dépassé juste avant son lot final | Ancien message `sent`, nouveau message `dead`, appareil 403 et incident conservé |

Lecture du code : `attemptsOf` propage les identités de tentative utiles à la remise comme à l'erreur. `deviceGuard` les revalide dans les écritures SQL de destination et de résolution. Le bouton manuel transmet les tentatives acceptées au lieu de décider uniquement sur `applied`. L'outbox garde ses conditions de bail/clôture et son résultat `sent` ou `dead` ; une réponse dépassée ne devient pas un succès ou un échec fictif.

La condition `when` de `createNotifier` est appliquée aux INSERT de notification et d'outbox dans le même lot : pas d'incident ni d'envoi orphelin si la panne a cessé avant l'écriture. Ses clauses sont construites par le backend ; aucun corps de requête publique n'est directement utilisé comme clause SQL. Les appels sans condition conservent leur comportement. Les tests N28, N29 et N30 passent également : plusieurs appareils, deux essais manuels et succès intercalé avant la création d'incident.

## 3. Régressions, données et accès

- **Dix appareils / deux canaux en échec :** AP-A3 exécute le véritable ordonnanceur local. Huit notifications métier produisent seize envois, puis deux alertes uniquement vers l'autre canal. Les dix abonnements et les dix-huit lignes d'historique sont conservés. 99 appels simulés, puis aucun nouvel appel lors du contrôle deux heures plus tard sans nouvel événement. Pas de cascade autonome reproduite.
- **Rapport quotidien :** fonction réelle appelée à 10 h Paris, idempotence vérifiée dans AP-A1 ; tests historiques hiver/été et tests d'automatisation rejoués.
- **Abonnement / expiration / clôture :** suites précédentes rejouées, y compris expiration concurrente, 404/410, réactivation refusée et clôture pendant un envoi. Un ancien 400 définitif reste dans l'historique ; ce correctif ne le rejoue pas automatiquement.
- **Authentification :** 25 contrôles WebAuthn supplémentaires réussis ; sessions, réauthentification et récupération couvertes dans les suites STUDIO. Aucun changement du moteur d'authentification ou de la configuration RP/origine. Les authentificateurs locaux sont logiciels, pas une nouvelle validation physique Face ID.
- **D1 / sauvegardes :** onze migrations, aucune nouvelle migration ni modification des anciennes depuis `402b1ff`. La suite P3-A2 réussit à nouveau : session après migration, sauvegarde chiffrée, restauration, même passkey utilisable et dix codes de secours conservés.
- **Secrets / VAPID / ressources :** code de génération, assistant de mise à jour, liaisons `ops/`, sauvegarde, clé VAPID et cache D1 inchangés par le correctif. Les tests de mise à jour conservent les ressources et secrets simulés. Aucun secret réel ou export D1/KV n'a été lu ou publié par Work.

Le fondateur indique que D1, accès et sauvegardes ont déjà été conservés lors du passage réel à `d05cf65`. Cette déclaration est distinguée de nos essais locaux. Pour cette nouvelle mise à jour, le code prévoit la conservation ; nous ne prétendons pas avoir inspecté les ressources distantes du compte Cloudflare.

## 4. Tests et compilations

Exécution indépendante : Linux, Node 24.22.3, npm 11.19.1, installation `npm ci --ignore-scripts --no-audit --no-fund`. [Journaux expurgés](qa/apple-push-review/README.md).

| Suite | Réussis / exécutés |
| --- | --- |
| Backend et STUDIO | 134 / 134 |
| Frontend | 74 / 74 |
| Inventaire / intégration | 16 / 16 et 13 / 13 |
| Reviews générales / v1.3 / v1.4 / risques | 4 / 4, 2 / 2, 6 / 6, 1 / 1 |
| Contre-audits push 1 / 2 / 3 | 15 / 15, 10 / 10, 5 / 5 |
| D1 strict | 1 / 1 : 300 clients et 130 réponses webhook vérifiées |
| WebAuthn avec bibliothèque | 25 / 25 |
| **Total existant** | **306 / 306** |
| Nouveaux contrôles indépendants AP-A1/A2/A3 | **3 / 3** |
| Contrôles commerciaux, comptés séparément | **13 / 13** |

**Total : 309 tests réussis, zéro échec ; plus 13 contrôles commerciaux réussis.** Aucun ancien test modifié. Lors de l'écriture d'AP-A3, notre premier comptage attendait à tort une notice de sauvegarde avant 3 h Paris ; le test a été ajusté à l'horaire effectif et exige désormais les dix-huit envois exacts. Ce n'était pas une anomalie du produit et aucun correctif backend n'a été appliqué pour le faire passer.

Les compilations boutique ordinaire, boutique TEST, STUDIO, Worker **dry-run** et Pages Functions réussissent. Audit npm complet : **0 vulnérabilité** ; audit `--omit=dev` : **0 vulnérabilité**. Dépendances et `package-lock.json` inchangés. Une interruption de l'environnement d'audit pendant le premier build a nécessité de reprendre ce build ; seules les exécutions complètes sont retenues dans les preuves.

### Linux et Windows sur GitHub

Les six jobs des trois exécutions CI sont verts : [vérification](https://github.com/Ryaax93/sayless/actions/runs/46168240102), [intégration](https://github.com/Ryaax93/sayless/actions/runs/46168240084), [PR](https://github.com/Ryaax93/sayless/actions/runs/46168246354). Les journaux complets Linux et Windows du premier run ont été lus, SHA vérifié, comptes de tests concordants, P3-R1a/b et D1 strict réussis, aucune occurrence de `fetch failed`.

Il s'agit de preuves CI Windows, pas d'une exécution sur le PC du fondateur. Les 123 erreurs D1 historiques de son PC ne sont ni reproduites ici ni expliquées à distance ; aucun réessai n'a été ajouté pour les masquer.

## 5. Offre gratuite et recette restante

AP-A3 observe au maximum **39 appels D1 et 22 appels externes par invocation**, avec dix appareils. Le scénario existant à quatre services reste vert, ainsi que N24. Les nouvelles gardes ajoutent des conditions SQL dans les lots existants ; elles ne multiplient pas les appels externes. Les contrôles locaux de budget restent sous les plafonds documentés de 50.

Bundles : Worker + STUDIO **1075,02 Kio** (204,46 Kio gzip), fonctions Pages **140 Kio**. Contrôle statique de l'offre gratuite réussi, aucun `nodejs_compat` ajouté.

**Réserves de recette externe, non blocages de cette mise à jour TEST :** temps CPU réel, volumes quotidiens D1/KV et réception physique iPhone. La limite Free de 10 ms CPU par invocation ne se déduit pas de la durée des tests locaux. Mesurer les chemins courants et les renouvellements VAPID dans TEST ; ne pas activer une offre payante automatiquement. Sources : [limites Workers](https://developers.cloudflare.com/workers/platform/limits/), [limites D1](https://developers.cloudflare.com/d1/platform/limits/).

Après la mise à jour que le fondateur décidera séparément : confirmer le SHA, ouvrir l'installation STUDIO existante avec Face ID, lancer un nouvel essai, distinguer `201 accepté` de « Réception constatée » et de l'affichage effectif sur l'iPhone. Vérifier Discord, clôturer les anciens échecs via la réauthentification prévue en conservant leur historique, observer les alertes pendant au moins deux heures et le prochain rapport quotidien. **Ne pas régénérer VAPID ni recréer D1/KV pour corriger Topic.**

La procédure existante est `docs/NOTIFICATIONS-PUSH.md`, **section 10**. Aucun bloc de déploiement, diagnostic distant, restauration ou modification de secrets n'a été exécuté par Work.

## 6. Transmission à Claude

1. **GO TEST ; réserve P3-R1 levée dans les scénarios examinés.** Aucun correctif backend supplémentaire exigé par cet audit ciblé.
2. Intégrer si souhaité `tests/review/apple-push-integrity.test.mjs` aux vérifications Linux/Windows : trois contrôles supplémentaires, aucun changement des anciens critères.
3. Nuancer seulement la documentation sur les huit Topic « refusés à coup sûr » : il s'agit d'une prédiction sous hypothèse, pas de huit refus Apple mesurés.
4. Recueillir, après mise à jour autorisée, le résultat Apple, la réception iPhone et les métriques CPU. Conserver la distinction entre simulation, acceptation fournisseur et réception physique.
5. Le repli D1 du banc reste un nettoyage coordonné possible ; les nouveaux tests Work le désactivent et passent une base explicite. Il ne bloque pas ce correctif et n'a pas nécessité d'affaiblir les anciens tests.

Livraison Work limitée à ce rapport, aux preuves, au changelog et à un nouveau fichier de tests. Aucun runtime, design, prix, stock, dépendance, domaine, paiement réel ou ressource de production modifié ; aucune fusion.
