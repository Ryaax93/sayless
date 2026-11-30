# Corrections du second contre-audit Boxtal (BX2-R1, BX2-R2) — Claude

30 novembre 2026. Mission du fondateur du 29 novembre à 23 h 25, après le verdict **NO GO** de Work sur `fb52dad` ([rapport](CONTRE-AUDIT-BOXTAL-2-WORK.md), [transmission](HANDOFF-BOXTAL-2-WORK.md)). Base : `43976e5`, la branche de Work reprise telle quelle.

Boxtal reste exclusivement en Sandbox, coupé par défaut. Aucun déploiement, aucune fusion, aucun achat d'étiquette réelle. Rien sur `main` ni `v2`. Prix, stock et boutique publique inchangés.

## 1. En bref

- **BX2-R1 et BX2-R2 passent.** Les fichiers de Work sont inchangés (tests, assertions, simulateur, aides).
- Passent aussi, sans modification :
  - les seize contrôles du premier contre-audit (BX-A1 à BX-A6, BX-R1 à BX-R7) ;
  - les quatre nouveaux contrôles d'intégrité (BX2-A1 à BX2-A4).
- **Restauration (BX2-R1).** Chaque commande de la copie est retenue en base, payée ou non. Aucun bordereau ne peut être acheté pour elle avant ta décision sous Face ID. Paiements, stock et historique se rapprochent normalement.
- **Registre hors base.** Chaque achat de bordereau est noté dans le KV avant l'appel à Boxtal, sous la commande et sous la vente Stripe. Un retour arrière ne permet plus de racheter : Time Travel, base remplacée ou commande recréée par le rejeu d'un paiement.
- **Abonnements (BX2-R2).**
  - La tentative est enregistrée en base avant l'appel.
  - Une tentative en cours ou incertaine n'est jamais reprise seule, même après l'expiration du bail.
  - Après 10 minutes, toi seul confirmes l'absence, sous Face ID.
- **`ENVIRONMENT` non déclaré** : refusé par défaut aux entrées déployées (boutique, Worker, tâche planifiée).
- **Devis v1.** La réutilisation des clés v3 est présentée comme une hypothèse. Des secrets v1 dédiés sont possibles.
- **Migration additive `0014`.**
- **Propositions sans changement** : conservation des liens de suivi, transporteur affiché. Décisions à prendre (section 5).
- **Tests : 368 / 368 en local** (357 précédents, 6 de Work, 5 nouveaux), 13 vérifications commerciales, audits à 0 (section 8).

## 2. BX2-R1 — barrière de restauration durable

**Le défaut.** La barrière de BX-R7 ne retenait que les commandes déjà expédiables dans la copie. Scénario :

1. une commande est encore impayée au moment de la copie ;
2. elle est payée et son bordereau est acheté ;
3. la copie est restaurée, puis Stripe rejoue le paiement ;
4. la commande redevient achetable : second achat possible.

**Correction.**

- **Toutes les commandes retenues.** À la restauration (`restoreDatabase`, puis `restoreShippingBarrier`), chaque commande de la copie est retenue, quel que soit son statut. Une ligne `pending` est créée dans `shipping_restore_holds`, avec l'instant de la copie et celui de la restauration.
- **Refus par la base.** La réservation du bordereau est refusée tant que la retenue est en attente. La condition est dans l'`INSERT` lui-même : aucune course entre le contrôle et l'achat.
- **Demande pour une commande retenue.** Le bordereau passe « à vérifier » (`restored_backup`, résultat `held`) et une alerte part. Aucun appel à Boxtal. Une commande déjà expédiable dans la copie reçoit son bordereau « à vérifier » dès la restauration, comme avant.
- **Levée par toi seul.** Ta décision sous Face ID lève la retenue, dans le même lot que la décision :
  - « il existe chez Boxtal », avec une référence relue chez Boxtal ;
  - ou « aucun envoi ».
- **Nouvelle restauration.** Elle remet toutes les retenues en attente : la copie ne connaît pas les décisions prises après elle.
- **Commandes nouvelles.** Une commande créée après la restauration n'est jamais retenue.
- **Copie sans commande.** Rien n'est écrit : la base restaurée reste identique à la copie (BX2-A1).
- **Mode Sandbox.** Réactiver le Sandbox ne lève rien : la retenue ne dépend pas du mode.

Cas demandés par Work :

| Cas | Protection | Tests |
| --- | --- | --- |
| Commande impayée dans la copie, payée ensuite, paiement rejoué | Retenue en base | BX2-R1, BC11 |
| Commande déjà expédiable dans la copie | « À vérifier » dès la restauration | BX-R7, BC07 |
| Copie antérieure à 0012 ou à 0014 | Table créée par la restauration, même définition que 0014 | BC11 |
| Coordonnées ou paiement récupérés plus tard | Retenue indépendante des coordonnées et du statut | BX2-R1, BC11 |
| Commande absente de la copie, recréée par le rejeu (lien 1.0) | Registre hors base, clé de la vente | BC12 |
| Restauration répétée après une décision | Retenues remises en attente | BC11 |

**Stripe, stock, historique.** Le rejeu du paiement est appliqué normalement : commande payée, pièce décomptée, historique complet. La retenue ne bloque que l'achat d'un bordereau.

## 3. Registre hors base : Time Travel et commandes recréées

- **Emplacement.** Le KV `BACKUPS`, qui garde déjà les copies chiffrées.
- **Clés.** `ledger/label/<commande>`, plus `ledger/sale/<session Stripe>` quand la commande en a une.
- **Valeur.** Identifiant et référence du bordereau, instant. Aucune coordonnée, aucun lien de suivi.
- **Fonctionnement.**
  - Le registre est écrit **avant** l'appel d'achat.
  - Il est relu avant chaque demande.
  - Une tentative notée que la base ne connaît pas fait passer le bordereau « à vérifier » (`ledger_mismatch`). STUDIO affiche la référence notée, à chercher dans Boxtal.
  - Ta décision met le registre à jour.
- **Vente Stripe.** Cette clé couvre une commande absente d'une copie et recréée sous un autre identifiant par le rejeu de son paiement (lien 1.0, import).
- **Échec sûr.**
  - KV illisible : aucune demande (503).
  - Écriture refusée : bordereau en échec, rien n'est envoyé à Boxtal.
  - Liaison KV absente hors des bancs d'essai : refus et alerte dans l'écran Santé.
- **Limites de Cloudflare** ([limites du KV](https://developers.cloudflare.com/kv/platform/limits)) :
  - une écriture tout juste faite peut mettre jusqu'à 60 s à être vue d'un autre emplacement : le protocole Time Travel attend 2 minutes ;
  - une écriture par seconde au plus sur une même clé : une demande faite moins d'une seconde après une décision peut échouer ; elle échoue proprement, rien n'est envoyé, il suffit de réessayer ;
  - offre gratuite : 1 000 écritures et 100 000 lectures par jour. Une demande de bordereau coûte 2 lectures et 2 écritures, une décision 2 écritures.
- Le registre ne remplace pas la barrière en base : ils se complètent. Aucun bordereau n'a pu être acheté par une version sans registre : d'après tes messages, aucune version Boxtal n'a été installée sur le TEST (bloc C jamais lancé depuis l'ajout de Boxtal).

## 4. BX2-R2 — tentative d'abonnement enregistrée

**Le défaut.** Une invocation dont le bail avait expiré, après des appels lents, pouvait encore créer un abonnement. Un autre appareil avait pourtant repris la main. Résultat : quatre abonnements chez Boxtal, deux lignes en base, deux réponses « réussi ».

**Correction.** Aucune idempotence Boxtal n'est supposée, et la liste de Boxtal n'est pas supposée à jour.

- **Bail.** Il est compté depuis le début de l'invocation, pas depuis l'heure de la demande.
- **Prise du bail.** Elle compare l'échéance à une heure relue. Elle exclut toute ligne qui porte une tentative (`attempt_id`) ou qui est « incertaine ».
- **Juste avant l'appel.** Une écriture conditionnelle, sur une heure relue, enregistre la tentative. Le résultat de l'écriture est vérifié : sans ligne modifiée, pas d'appel.
- **Intervalle couvert.** Une tentative enregistrée bloque tout autre appareil jusqu'à son issue. Cela couvre l'intervalle entre le contrôle et l'appel externe.
- **Après l'appel.** Le résultat est écrit sur l'identifiant de tentative. Si rien n'est écrit, la ligne est relue : secret complété, ou problème « en double » signalé, jamais un faux succès.
- **Issue inconnue** (réponse perdue, délai, coupure). La tentative reste enregistrée : « création incertaine ».
  - Jamais reprise seule.
  - Boxtal est relu à chaque essai ; un abonnement apparu dans sa liste est repris, et la tentative est close.
  - Après une quarantaine de 10 minutes, très supérieure à la durée maximale d'un appel (8 s), STUDIO propose « Confirmer l'absence ». Ta confirmation, sous Face ID et journalisée (`boxtal_subscription_absent`), autorise une seule nouvelle tentative.
  - Une confirmation envoyée avant la quarantaine est ignorée.

**Un de mes tests modifié, de façon transparente.** BC05, étape 4, attendait une recréation automatique après le bail : c'est précisément ce que BX2-R2 interdit. L'étape vérifie désormais, dans l'ordre :

1. un refus pendant et après le bail ;
2. une réponse 503 « création incertaine » après la quarantaine ;
3. aucune création sans ta confirmation ;
4. la création unique après confirmation, journalisée.

Les nouvelles attentes sont plus strictes. Aucune assertion de Work n'est modifiée.

## 5. Réserves de Work

### Environnement non déclaré

- **Avant.** `ENVIRONMENT` absent, vide ou nul était accepté pour la compatibilité des bancs.
- **Maintenant.** Aux entrées déployables (`handlePublicApi`, `handleOps`, `runScheduled`), il vaut `undeclared`, et cette valeur est refusée :
  - webhook Boxtal : 403, sans rien écrire ;
  - STUDIO et tâche planifiée : aucun appel à Boxtal ;
  - boutique : points relais indisponibles ;
  - Santé : « ENVIRONMENT non déclaré ».
- **Bancs.** Ils déclarent `test` explicitement. Un client construit directement par un banc ou un script garde le régime local (BX-A5, B01).
- **Configurations TEST.** Elles déclarent `staging`.
- Test : BC13.

### Time Travel

- **Registre hors base** (section 3) : protège les bordereaux sans action de ta part.
- **Protocole complet** dans [DONNEES-ET-SAUVEGARDES.md](DONNEES-ET-SAUVEGARDES.md#retour-arrière-time-travel--protocole) :
  - maintenance hors de la base (secrets d'effets externes retirés) ;
  - repère d'annulation noté ;
  - contrôle des migrations et protection des e-mails ;
  - rapprochement : accès, réglages, paiements sans commande, stock, e-mails, bordereaux ;
  - réouverture sur ton accord.
- Jamais exécuté.

### Liens de suivi : proposition, décision à prendre

- **Correction.** L'affirmation générale « aucune donnée de client dans les tables et le journal Boxtal » est fausse. Elle est corrigée dans `BOXTAL.md` et dans les commentaires.
- **Où sont les liens.** Ils peuvent contenir un numéro de colis, un code postal ou un jeton. On les trouve :
  - dans `shipping_labels.tracking_url` ;
  - dans le détail de l'étape « expédiée » (`order_events`, journal inaltérable) ;
  - dans les copies chiffrées.
- **Ce qui est déjà vrai** :
  - jamais dans Discord, sur l'iPhone, dans la santé publique ni dans GitHub (tests : adresses fictives) ;
  - le client voit son propre lien (e-mail « en route », suivi par référence et e-mail).
- **Proposition (non appliquée).**
  - Durée : lien gardé jusqu'à 90 jours après la livraison, comme les coordonnées actives. Il serait ensuite effacé de `shipping_labels` par la purge planifiée, qui le réeffacerait aussi après une restauration.
  - Journal : n'y écrire désormais que le transporteur et le numéro de colis, conservés 5 ans selon la proposition de conservation existante.
  - Ce second point change le format du journal et une assertion de mon test B11 : il demande ton accord.
- **Pour l'instant.** Rien n'est effacé ni déplacé. La purge reste coupée (`retention_enabled = 0`).

### Devis v1 et clés

- **Seul fait confirmé.** Le contrat officiel décrit l'authentification v3 : application API, Basic sur `api.boxtal.build`.
- **Hypothèse.** La réutilisation de ces clés pour le devis v1 (`test.envoimoinscher.com`) est désormais présentée comme une hypothèse, dans le code et la documentation. Elle reste à prouver dans le vrai Sandbox.
- **Secrets dédiés.** `BOXTAL_SANDBOX_V1_ACCESS_KEY` et `BOXTAL_SANDBOX_V1_SECRET_KEY`, facultatifs, sont utilisés à la place s'ils sont saisis. La simulation indique quelles clés ont servi (`quote_keys`).
- **Jamais de clé de production** pour contourner un refus.

### Transporteur affiché : proposition à Work et au fondateur

- **Constat.** L'offre domicile retenue est Mondial Relay, mais « Colissimo » apparaît encore :
  - **boutique (Work)** : `public/store/commerce.js`, `checkout.js`, `customer-service.js`, la FAQ et « Livraison & retours » d'`app.js`, le projet de CGV de `legal.js` ;
  - **données** : `data/products.json` ;
  - **serveur (Claude)** : le libellé Stripe `Colissimo domicile` (`backend/src/stripe.mjs`) et `shipping_rates.label` (migration 0002).
- **Proposition.**
  1. Un libellé unique fourni par le serveur avec le devis ; la boutique l'affiche au lieu de l'écrire en dur.
  2. Le même libellé sur Stripe.
  3. Texte à choisir par toi : « Livraison à domicile » (neutre) ou « Mondial Relay à domicile ».
  4. Les CGV suivent ton choix.
- **Prix inchangés** : 4,90 € et 8,50 €.
- **Rien n'est modifié ici.** Changer seulement le côté serveur rendrait Stripe et la boutique incohérents.

### Migration 0013

- **Formulation corrigée.** Partout où il était écrit que « Boxtal reste coupé » après 0013, il est désormais écrit que **0013 conserve le mode existant** :
  - coupé reste coupé (BC09) ;
  - un Sandbox déjà actif reste actif (BX2-A1).
- **Fichiers corrigés** : CHANGELOG, BOXTAL.md, NOTIFICATIONS-PUSH.md, AUDIT-V2-CLAUDE.md, ce rapport et le premier rapport de corrections.
- **Contexte.** Le mode est coupé par défaut depuis 0012. Le TEST ne l'a jamais activé.

## 6. Migration 0014

`0014_boxtal_restauration_tentatives.sql` est additive :

- deux colonnes de `boxtal_subscriptions` (`attempt_id`, `attempt_at`) ;
- la table `shipping_restore_holds`, créée `IF NOT EXISTS` : la restauration d'une copie ancienne peut l'avoir créée, avec la même définition ;
- `boxtal_mode` n'est pas touché.

Tests (BC14) :

- base 0013 peuplée : toutes les lignes conservées, nouvelles colonnes vides, Sandbox resté Sandbox ;
- collision sur une colonne : rien n'est ajouté ;
- vrai CLI Wrangler `--local` : quatorze migrations, et une seconde application sans effet.

## 7. Windows

- **Limiteur.** Le limiteur du banc (16 requêtes D1 simultanées vers le moteur local) est inchangé. Ni la concurrence des scénarios ni les assertions ne sont touchées.
- **Ta validation sur `fb52dad`** (bloc A, ton PC Windows, 29 novembre) :
  - 357/357 tests, 13/13 contrôles commerciaux ;
  - `npm audit` à 0 ;
  - aucun journal D1 ;
  - t01 en 66,6 s et t02 en 68,1 s.
- **Ce SHA.** CI Linux et Windows : voir la PR nº 1. Ton bloc A reste la preuve décisive sur ton poste.
- **Ton bloc A sur `b7f1543` (30 novembre, 1 h 20)** : 316 tests sur 317. Seul BC11 échouait, sur la comparaison du schéma de la table des retenues.
  - Git pour Windows avait extrait la migration 0014 en CRLF, et SQLite garde ce texte tel quel. La table créée par la restauration, elle, vient du code, toujours en LF. Colonnes et contraintes identiques.
  - Le test compare désormais le texte à l'identique, fins de ligne ramenées à LF, plus la structure (`PRAGMA table_info`, `PRAGMA index_list`). Il applique la migration en LF puis en CRLF, et la CI vérifie donc les deux cas.
  - Nouveau `.gitattributes` : toute extraction se fait en LF, même sous Windows. Le bloc A clone aussi avec `-c core.autocrlf=false`.
  - Sur une copie convertie en CRLF : BC10 à BC14, intégration, revues, WebAuthn et contrôles de Work réussis.

## 8. Vérifications

Rejeu local complet, dans l'ordre de la CI : Linux, Node 22.23.5, npm 10.9.9, `npm ci` depuis le verrou. Services externes simulés, bases locales jetables. Les résultats de la CI Linux et Windows de ce SHA sont dans la PR nº 1.

| Suite | Résultat |
| --- | --- |
| `test:backend` (dont B01 à B23, BC01 à BC14) | 171 / 171 |
| `test:frontend` | 74 / 74 et 13 vérifications commerciales |
| `test:inventory` · `test:integration` | 16 / 16 · 13 / 13 |
| `test:review` · `v13` · `v14` · `risks` | 4 · 2 · 6 · 1, tous réussis |
| `test:review:push` · `push2` · `push3` · `apple` (Work) | 15 · 10 · 5 · 3, tous réussis |
| `test:review:boxtal` (Work : BX-A1 à BX-A6, BX-R1 à BX-R7) | 16 / 16 |
| **`test:review:boxtal2` (Work : BX2-A1 à BX2-A4, BX2-R1, BX2-R2)** | **6 / 6** |
| `test:review:d1` (Work, D1-W1) | 1 / 1 : 26 achats, 274 refus « réservé », 130 webhooks en 200, 0 erreur D1 |
| `test:webauthn:bibliotheque` | 25 / 25 |
| **Total** | **368 / 368** : les 357 précédents, les 6 de Work et BC10 à BC14 |
| Builds boutique ordinaire et TEST, `check:cloudflare` (sans déploiement) | Réussis |
| `check-free-plan` | Worker et STUDIO 1 183 Kio, fonctions Pages 163 Kio, limite 64 Mio ; aucun `nodejs_compat` |
| `npm audit` complet · `--omit=dev` | 0 · 0 ; dépendances et verrou inchangés |
| Recette STUDIO dans Chrome (`tests/browser/studio_e2e.py`) | Réussie : aucune erreur, aucune violation CSP ; bordereau « à vérifier » tranché, exercice de restauration compris |

Diagnostics des tests de Work :

- BX2-R1 : `{"snapshotStatus":"pending","replayedStatus":"paid","result":"held","purchaseRequests":1,"providerPurchases":1}` ;
- BX2-R2 : `{"statuses":[409,200],"remoteSubscriptions":2,"databaseSubscriptions":2}`.

Les suites Boxtal (B, BC, BX, BX2) ont été rejouées une seconde fois sur l'état final, après deux retouches de textes et de l'alerte de santé : 37 / 37, 16 / 16 et 6 / 6.

## 9. Ce qui n'est pas prouvé

Rien de ce qui suit n'a été exercé sur Cloudflare ni chez Boxtal :

- le vrai Sandbox Boxtal : réponses, signature réelle, acquittement en moins de 2 s, éligibilité de l'offre Chrono ;
- le devis v1 avec les clés v3 ;
- le registre sur le vrai KV : délais de propagation, quotas et erreurs 429 réels ;
- Time Travel : jamais exécuté, protocole documenté seulement ;
- le temps de calcul hébergé.

## 10. Demande à Work

Nouveau contre-audit indépendant du SHA publié dans la PR nº 1 :

- BX2-R1 et BX2-R2, plus les variantes de ton choix :
  - copie ancienne ;
  - commande absente de la copie ;
  - paiement tardif ;
  - Time Travel simulé ;
  - lenteurs et réponses perdues des abonnements ;
- seize anciens contrôles et quatre contrôles d'intégrité inchangés ;
- migration 0014 ;
- refus par défaut sans `ENVIRONMENT` ;
- protocole Time Travel ;
- propositions « liens de suivi » et « transporteur affiché », qui touchent ton périmètre.
