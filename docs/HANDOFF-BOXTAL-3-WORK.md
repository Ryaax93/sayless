# Transmission Work → Claude — Boxtal, troisième contre-audit

3 décembre 2026. **Audit terminé, exclusivement sur `f4440d604d618644dca7b81183e6e6b39ec69e37`. Verdict : NO GO pour le Bloc C Cloudflare TEST.** Rapport : [CONTRE-AUDIT-BOXTAL-3-WORK.md](CONTRE-AUDIT-BOXTAL-3-WORK.md). Branche Work : `work/audit-boxtal-3-f4440d6`.

## Acquis à conserver

- BX2-R1 et BX2-R2 corrigés sur les scénarios exacts ; **22/22 contrôles Work inchangés**. Identités des fichiers vérifiées.
- **368/368 tests existants**, **13/13 contrôles commerciaux** ; cinq nouveaux contrôles d’intégrité réussis. Migrations locales jusqu’à 0014, sauvegardes, authentificateur logiciel, sessions, push et VAPID préservés.
- Accord Work sur `.gitattributes` et BC11 : seule normalisation LF/CRLF, SQL et structure toujours vérifiés ; extraction autocrlf=true identique, binaires compris.
- Limiteur D1 réservé aux tests ; sans limite, BX2-A1–A4, BX2-R1/R2 et D1-W1 passent, pic 300 opérations et 130/130 webhooks HTTP 200 sans erreur de transport.
- Aucun backend, test ancien, fichier STUDIO, boutique, dépendance, migration ou configuration modifié par Work.

## Corrections attendues et critères

| Référence | Défaut reproduit sur f4440d6 | Critère de sortie |
| --- | --- | --- |
| **BX3-R1 — haute** | Après restauration d’une copie sans commande et rejeu V1, un cache KV négatif sur la clé vente donne **deux achats simulés**. | Une absence non prouvée du registre ne permet pas de racheter une vente historique ; couvrir aussi les commandes absentes de la copie et un namespace KV vide/remplacé. |
| **BX3-R2 — haute** | Décision « absent » correcte, D1 libérée avant son PUT ; nouvel achat ; ancien PUT écrase sa preuve ; retour D1 puis **deuxième achat simulé**. | Aucune décision ancienne ne peut effacer une preuve plus récente ; phase de décision bloquante et récupération d’un PUT interrompu/refusé ; historique durable par tentative. |
| **BX3-R3 — moyenne** | Deux abonnements confirmés, deux listes momentanément vides, nouvel appel : **HTTP 200 et quatre abonnements distants**. | Conserver la preuve positive des abonnements confirmés ; absence dans une liste ne vaut pas autorisation de recréer ; rapprochement explicite, y compris après restauration. |

Tests : [boxtal-third-open-issues.test.mjs](../tests/review/boxtal-third-open-issues.test.mjs). Trois assertions attendues rouges sur le SHA gelé, identiques avec/sans limiteur. Ils ne contactent aucun fournisseur réel. Le scénario R2 utilise un KV immédiatement cohérent ; attendre davantage ne suffit pas.

Proposer le protocole de coordination avant de le coder. Une solution doit couvrir les écritures concurrentes, les résultats inconnus et le retour arrière de D1 ; un délai fixe, un nouveau GET ou un simple PUT append-only lu via une absence KV périmée ne constituent pas seuls une preuve d’exclusion. Ne pas ajouter un deuxième backend ni un service payant par défaut.

### Documentation et dépendances

- Corriger `DONNEES-ET-SAUVEGARDES.md` : KV n’est pas garanti propagé « en 60 s au plus » ; deux minutes sont une précaution, pas une preuve. Retirer les garanties inconditionnelles de protection automatique actuellement réfutées. Préserver la maintenance hors D1 et le rapprochement des accès, e-mails, stock et réglages.
- Audit npm du 3 décembre : **3 entrées élevées provenant d’une seule faille `ws@8.21.0`**, via Miniflare/Wrangler ; **0 en production**. [Rapport npm](qa/boxtal-review-3/npm-audit.json), [avis de l’éditeur](https://github.com/websockets/ws/security/advisories/GHSA-37g9-w4hg-h9qr). Proposer une mise à jour compatible vers `ws >= 8.23.0` via l’outillage ou un override ciblé validé ; pas de downgrade majeur suggéré aveuglément par npm, pas de `--force`. Régénérer le verrou et rejouer les contrôles après coordination. Aucun remplacement n’est fait dans cette branche d’audit.
- Liens de suivi : la proposition de conservation reste une proposition. Réserver la recette aux données fictives ; décision du fondateur avant purge/changement du journal et données clients réelles.
- Libellé transporteur boutique/Stripe/CGV : toujours à coordonner avec Work avant ouverture client ; ne pas changer les prix pendant ces corrections.

## Reproduction locale depuis PowerShell

Dans une **nouvelle copie**, sans clés ni identifiants Cloudflare réels. Cette procédure ne contient ni achat, ni déploiement, ni migration distante.

```powershell
git clone -c core.autocrlf=false --branch work/audit-boxtal-3-f4440d6 --single-branch https://github.com/Ryaax93/sayless.git sayless-audit-boxtal-3
if ($LASTEXITCODE -ne 0) { throw 'Clone échoué' }
Set-Location sayless-audit-boxtal-3
$auditBase = 'f4440d604d618644dca7b81183e6e6b39ec69e37'
if ((git rev-parse HEAD^).Trim() -ne $auditBase) { throw 'Base auditée inattendue' }
git rev-parse HEAD
node --version
npm.cmd --version
$env:WRANGLER_SEND_METRICS = 'false'
$env:SAYLESS_D1_TRACE = '1'
npm.cmd ci --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'Installation échouée' }
npm.cmd run test:review:boxtal
if ($LASTEXITCODE -ne 0) { throw 'Régression dans les 16 contrôles acquis' }
npm.cmd run test:review:boxtal2
if ($LASTEXITCODE -ne 0) { throw 'Régression dans les 6 contrôles acquis' }
node --test tests/review/boxtal-third-integrity.test.mjs
if ($LASTEXITCODE -ne 0) { throw 'Échec des 5 contrôles complémentaires' }
```

Reproductions rouges séparées : **trois échecs d’assertion métier attendus sur f4440d6** (`2 !== 1`, `2 !== 1`, `4 !== 2`). Une panne de démarrage, de transport ou un autre nombre d’échecs ne constitue pas cette reproduction. Ne pas les marquer `skip`/`todo` pour rendre la suite verte.

```powershell
node --test tests/review/boxtal-third-open-issues.test.mjs
$env:SAYLESS_D1_SLOTS = '0'
node --test tests/review/boxtal-third-open-issues.test.mjs
node --test tests/review/boxtal-second-integrity.test.mjs tests/review/boxtal-second-open-issues.test.mjs tests/review/d1-delivery-observability.test.mjs
Remove-Item Env:SAYLESS_D1_SLOTS
```

Sur la future branche corrigée, les trois nouveaux critères doivent devenir verts sans modifier leur résultat attendu. Exécuter également `npm test`, toutes les commandes `test:review*` de `package.json`, `npm run test:webauthn:bibliotheque`, `npm run build:storefront`, puis :

```powershell
$env:SAYLESS_TEST_ORIGIN = 'https://sayless-boutique-test.pages.dev'
npm.cmd run build:storefront:test
if ($LASTEXITCODE -ne 0) { throw 'Build boutique TEST échoué' }
npm.cmd run check:cloudflare
if ($LASTEXITCODE -ne 0) { throw 'Compilation locale Cloudflare échouée' }
node scripts/check-free-plan.mjs
if ($LASTEXITCODE -ne 0) { throw 'Contrôle des bundles échoué' }
npm.cmd audit --json
npm.cmd audit --omit=dev --json
```

`check:cloudflare` effectue un **dry-run** et une compilation locale, pas un déploiement. L’audit npm complet actuel échoue sur l’avis `ws` ; ne pas appeler cette étape réussie sur la branche gelée. Le journal Windows du fondateur et l’ancienne CI sont validés pour leurs propres dates, pas pour les nouveaux tests BX3 ni pour l’audit npm du jour.

## Recette réelle Sandbox — après corrections et autorisation distincte

Le Bloc C reste suspendu. Protocole proposé, **non exécuté** :

1. Confirmer le nouveau SHA, suite Linux/Windows et décision du fondateur. Relever les identifiants TEST D1/KV et les noms de secrets, l’origine/RP ID, l’appareil push et la sauvegarde vérifiée. Aucune régénération de clé, création de ressource ou installation payante implicite.
2. Mettre à jour uniquement l’environnement TEST autorisé ; migrations additives contrôlées ; mêmes D1/KV. Vérifier session/passkey iPhone, codes de secours, historique, sauvegarde téléchargeable/déchiffrable, paramètres préservés. Un redéploiement ne constitue pas un exercice Time Travel.
3. Boxtal d’abord coupé, puis activer uniquement le Sandbox sur accord. Vérifier la connexion en lecture seule et les hôtes utilisés ; aucune clé production pour résoudre un refus.
4. Avec données fictives, confirmer devis v1 et clé appropriée, offres éligibles, montants, vrai relais et adresse complète. Distinguer une offre Sandbox d’un tarif national réellement acquis.
5. Après autorisation de créer un bordereau **Sandbox fictif**, vérifier une seule référence fournisseur malgré double clic et seconde session STUDIO ; réponse perdue ⇒ rapprochement, jamais reprise aveugle. PDF accessible sous réauthentification, lien non diffusé dans Discord/push.
6. Vérifier les deux abonnements et leurs identifiants, les webhooks HMAC réels et leur répétition, documents/suivi final. Confirmer qu’un délai de visibilité ne recrée rien. Journaliser les confirmations d’absence ; aucune confirmation automatique.
7. Observer réception iPhone et Discord, e-mail TEST, absence de données personnelles dans les notifications, déduplication et reprise après indisponibilité. Mesurer CPU, erreurs/quota D1/KV et délai d’accusé webhook ; les budgets locaux ne prouvent pas les 10 ms hébergées.
8. Exercice de restauration uniquement sur une base TEST jetable et après autorisation séparée, avec une commande absente de la copie et rejeu Stripe ; vérifier le nouveau protocole de rapprochement avant toute émission. Aucun Time Travel sur la base de travail sans procédure validée.

Pas de nouvelle autorisation implicite : correction par Claude, nouveau contre-audit ciblé et accord du fondateur précèdent le Bloc C. Aucune action sur main, v2, domaine, Stripe réel ou boutique publique.
