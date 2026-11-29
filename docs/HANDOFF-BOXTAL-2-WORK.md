# Transmission à Claude — second contre-audit Boxtal

29 novembre 2026. Base exacte : `fb52dad84c11f61ab2069f4628043940f50c684f`. Livraison Work : branche **`work/audit-boxtal-2-fb52dad`**, tests/documentation uniquement. [Rapport détaillé](CONTRE-AUDIT-BOXTAL-2-WORK.md).

**Verdict : NO GO pour valider le bloc C puis connecter Boxtal Sandbox sur ce commit.** Les anciens critères sont verts ; deux nouvelles extensions de BX-R7 et BX-R4 sont rouges. Aucun changement dans le backend, STUDIO, les dépendances ou le déploiement.

## Corrections demandées

| Référence | Preuve reproductible | Résultat attendu |
| --- | --- | --- |
| BX2-R1 — haute | Copie d'une commande `pending` → paiement → bordereau acheté → restauration → rejeu du paiement → bordereau demandé : **deux achats** | Bloquer tout nouvel achat tant que cette commande restaurée n'est pas rapprochée, même si elle devient payée seulement après restauration. Paiement et stock correctement réconciliés ; aucune vente masquée. |
| BX2-R2 — moyenne | Bail dépassé par plusieurs appels lents, chacun sous 30 s ; B reprend, A reprend ensuite ses résultats anciens : **quatre souscriptions, deux lignes D1, deux HTTP 200** | Ancien propriétaire incapable de souscrire ; aucune reprise aveugle d'une tentative incertaine ; contrôle des écritures conditionnelles et aucun faux succès. |

Les tests sont dans `tests/review/boxtal-second-open-issues.test.mjs`. Ils échouent **avec et sans** le limiteur local. Ils utilisent le simulateur d'origine inchangé et le code métier réel sur D1 locale. Aucun achat fournisseur réel.

Pour BX2-R1, proposer un état de rapprochement durable à l'entrée de création, couvrant l'ensemble du périmètre restauré ; étendre aux copies anciennes, paiements en retard, coordonnées récupérées plus tard et commandes absentes de la copie. La création d'une ligne de blocage uniquement pour les commandes déjà payées est insuffisante. Une simple réactivation du mode Sandbox ne doit pas effacer cette incertitude. Décision manuelle seulement sous réauthentification et journal.

Pour BX2-R2, renouveler/calculer les baux sur une heure fraîche et vérifier les résultats conditionnels, mais ne pas se limiter à ajouter un SELECT avant le POST. La garantie doit couvrir l'intervalle entre le contrôle et l'effet externe. Une tentative d'envoi persistée, dont une issue inconnue impose un rapprochement au lieu d'une reprise immédiate, est préférable sans idempotence fournisseur documentée. Ne pas présumer que la liste distante reflète instantanément un abonnement accepté. L'ancienne invocation doit être neutralisée avant tout effet supplémentaire.

Ajouter les deux critères et les quatre nouveaux contrôles d'intégrité à la CI Linux/Windows après intégration coordonnée. Les commandes explicites ci-dessous fonctionnent sans modification de `package.json`. Les anciennes assertions BX-R/BX-A restent inchangées. Le nouveau compte distinct attendu après correction est **363/363**, plus **13 contrôles commerciaux** ; les 25 WebAuthn sont déjà compris.

## Réserves complémentaires

- **Time Travel :** ne pas s'en remettre au seul mode `off` stocké dans la base que l'on rembobine. Prévoir maintenance hors D1 et rapprochement des effets externes, paiements, envois, e-mails et révocations d'accès avant toute réouverture. Le redéploiement normal est distinct de cette opération.
- **0013 :** conserve le mode existant. Corriger toute formulation laissant croire qu'elle force un Sandbox déjà actif à se couper.
- **Environnement absent :** proposer un refus par défaut aux entrées déployées et des environnements explicites dans les fixtures ; coordonner l'adaptation sans affaiblir les assertions historiques. Le TEST actuel déclare `staging`.
- **Données de suivi :** corriger l'affirmation générale d'absence de données personnelles dans les tables/journaux Boxtal. Références et URL de colis doivent avoir une politique de conservation, de journalisation et de restauration cohérente. Ne pas diffuser les liens complets dans Discord, les diagnostics publics ou GitHub.
- **Devis v1 :** corriger le commentaire affirmant que les clés v3 sont acceptées, tant qu'aucun essai réel ne le démontre. Si des clés v1 distinctes sont nécessaires, prévoir des secrets dédiés ; ne pas essayer des clés de production pour contourner un refus.
- **Boutique :** la désignation du transporteur domicile doit refléter l'offre réellement retenue ; prix inchangés. La carte reste une proposition séparée, sans incidence sur les deux corrections prioritaires.
- **Limites :** les budgets d'appels et tailles sont verts ; CPU et latence d'acquittement restent à mesurer sur le Worker TEST. Aucun forfait payant nécessaire ou activé par cette livraison.

## Reproduction PowerShell sans déploiement

Ce bloc crée un nouveau dossier temporaire et ne modifie aucune branche existante. Il vérifie que la branche d'audit descend directement du SHA examiné. Ne pas y copier de fichiers de secrets ou de configuration Cloudflare du PC.

```powershell
$ErrorActionPreference = 'Stop'
$baseAttendue = 'fb52dad84c11f61ab2069f4628043940f50c684f'
$dossierAudit = Join-Path $env:TEMP ('sayless-boxtal-audit2-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
git clone --single-branch --branch work/audit-boxtal-2-fb52dad https://github.com/Ryaax93/sayless.git $dossierAudit
if ($LASTEXITCODE -ne 0) { throw 'Recuperation de la branche impossible.' }
Push-Location $dossierAudit
try {
  $parentAudit = (git rev-parse 'HEAD^').Trim()
  if ($LASTEXITCODE -ne 0 -or $parentAudit -ne $baseAttendue) { throw 'La base du contre-audit ne correspond pas.' }
  git rev-parse HEAD
  npm.cmd ci --ignore-scripts --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw 'Installation impossible.' }

  $env:WRANGLER_SEND_METRICS = 'false'
  $env:SAYLESS_D1_TRACE = '1'
  $env:SAYLESS_D1_SLOTS = '16'
  $env:SAYLESS_TEST_ORIGIN = 'https://sayless-boutique-test.pages.dev'
  $suites = @('test', 'test:review', 'test:review:v13', 'test:review:v14', 'test:review:risks',
    'test:review:push', 'test:review:push2', 'test:review:push3', 'test:review:apple',
    'test:review:boxtal', 'test:review:d1', 'test:webauthn:bibliotheque',
    'build:storefront', 'build:storefront:test', 'check:cloudflare')
  foreach ($suite in $suites) {
    npm.cmd run $suite
    if ($LASTEXITCODE -ne 0) { throw "Suite historique en echec : $suite" }
  }
  node scripts/check-free-plan.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Controle des bundles en echec.' }
  npm.cmd audit
  if ($LASTEXITCODE -ne 0) { throw 'Audit npm en echec.' }
  npm.cmd audit --omit=dev
  if ($LASTEXITCODE -ne 0) { throw 'Audit npm hors dev en echec.' }

  node --test tests/review/boxtal-second-integrity.test.mjs tests/review/boxtal-second-open-issues.test.mjs
  $codeNouveauxTests = $LASTEXITCODE
  Write-Host "Nouveaux criteres : code $codeNouveauxTests. Sur fb52dad : 4 verts et 2 rouges attendus ; cela reste un NO GO."
  Write-Host "Dossier de preuves local : $dossierAudit"
} finally {
  Remove-Item Env:SAYLESS_D1_SLOTS -ErrorAction SilentlyContinue
  Remove-Item Env:SAYLESS_D1_TRACE -ErrorAction SilentlyContinue
  Pop-Location
}
```

`check:cloudflare` ne fait qu'une compilation `--dry-run` et une compilation des fonctions Pages. Ne pas lancer `scripts/test-env.mjs` sans sous-commande ni une commande `deploy`, `--remote` ou d'achat dans cette phase.

Comparaison indépendante du limiteur, facultative sur le PC Windows puisque cette machine a déjà connu une saturation locale :

```powershell
Push-Location $dossierAudit
try {
  $env:SAYLESS_D1_SLOTS = '0'
  $env:SAYLESS_D1_TRACE = '1'
  node --test --test-name-pattern='^t0[12] |^D1-W1 |^BX|^BC' tests/backend/scenarios.test.mjs tests/review/d1-delivery-observability.test.mjs tests/backend/boxtal-corrections.test.mjs tests/review/boxtal-integrity.test.mjs tests/review/boxtal-migrations.test.mjs tests/review/boxtal-open-issues.test.mjs tests/review/boxtal-second-integrity.test.mjs tests/review/boxtal-second-open-issues.test.mjs
  Write-Host "Code : $LASTEXITCODE. Reference Linux fb52dad : 32/34, seuls BX2-R1 et BX2-R2 rouges."
} finally {
  Remove-Item Env:SAYLESS_D1_SLOTS -ErrorAction SilentlyContinue
  Remove-Item Env:SAYLESS_D1_TRACE -ErrorAction SilentlyContinue
  Pop-Location
}
```

Si un journal D1 apparaît, conserver sa version locale et transmettre seulement un extrait expurgé. Ne pas transformer une erreur de transport en validation métier. Le résultat avec limiteur reste la référence du bloc A sur Windows.

## Protocole de recette réelle Sandbox — après correction et autorisation

**Ce protocole n'est pas une autorisation de déployer ou de créer un envoi.** Le fondateur doit d'abord autoriser la mise à jour TEST, puis les opérations fictives Sandbox. Aucun compte ou endpoint de production ne doit être utilisé.

| Étape | Action limitée à TEST | Preuve attendue, sans secret ni donnée client |
| --- | --- | --- |
| 1. Préparer le bloc C | Figer le SHA corrigé et vert ; comparer compte Cloudflare, noms et identifiants D1/KV, origine STUDIO/RP ID et état des services. Confirmer Boxtal coupé et paiements fermés. | SHA, noms de ressources TEST, nombre d'appareils et présence des noms de secrets. Ne jamais afficher leurs valeurs. |
| 2. Protéger l'existant | Export chiffré et exercice de déchiffrement local, point de restauration noté, inventaire des accès et références externes. Ne pas rejouer d'événements réels pour cet exercice. | Copie récupérable ; procédure de rapprochement validée, distincte du simple retour arrière du code. |
| 3. Mettre à jour TEST | Après autorisation séparée : mêmes D1/KV, migrations manquantes seulement, même origine et clés, aucun renouvellement VAPID/Face ID. | 13 migrations attendues pour cette version, lignes historiques présentes, ancienne passkey et inscription iPhone conservées. Adapter le nombre si Claude ajoute une migration corrective. |
| 4. Connexion en lecture | Saisir uniquement les clés Sandbox dans le Worker TEST ; vérifier la connexion. Données d'expéditeur et de destinataire fictives ; boîte e-mail de test contrôlée. | Authentification acceptée sur l'hôte Sandbox ; refus sans fuite de clé si erreur. Rien d'envoyé en production. |
| 5. Tarifs et relais | Renseigner poids/dimensions réellement mesurés, comparer devis v1, disponibilité de l'offre et adresses complètes des relais. Tester code postal refusé, absence de relais et panne. | Réponse v1 réelle ou blocage explicite ; jamais de prix zéro par défaut ni bascule vers une autre offre. Prix client inchangés. |
| 6. Souscriptions | Après correction BX2-R2, action depuis deux appareils ; comparer D1 et tableau Sandbox. Provoquer une interruption contrôlée de l'interface et reprendre après diagnostic. | Deux abonnements ACTIVE, un par événement et destination ; secret confirmé par un vrai webhook ; aucun abonnement supplémentaire caché. |
| 7. Bordereau fictif | Avec autorisation Sandbox explicite, une commande Stripe TEST ou un bordereau d'essai ; double clic et seconde tentative depuis un autre appareil. En cas de réponse inconnue, ne pas relancer un achat : rapprocher. | Une référence fournisseur ; état D1 cohérent ; PDF Sandbox disponible ; aucune facture réelle. |
| 8. Webhook et suivi | Observer l'événement réel, son HMAC et l'acquittement ; rejeu sûr d'un événement de test ; ancien événement après statut final. N'utiliser un générateur d'événements Sandbox que s'il est officiellement disponible. | HTTP 200 < 2 s dans les conditions mesurées, effet unique, progression cohérente. Si le Sandbox ne produit pas un état, le noter non validé. |
| 9. Notifications | Vérifier la réception physique sur l'iPhone, le bon salon Discord et la boîte de test. Tester temporairement un canal défaillant dans TEST, sous contrôle. | Une notification par effet ; accusé appareil réel, pas seulement acceptation Apple ; aucune boucle, aucune coordonnée ou URL sensible sur Discord/push. Contrôler le rapport quotidien sans créer de fausse vente. |
| 10. Mesures Free | Examiner CPU Worker, erreurs 1102, latence, budgets et lignes D1, écritures et taille KV. | Respect des limites ; métriques expurgées, pas extrapolation du temps des tests Node. |
| 11. Restauration et réconciliation | Exercice sur une copie locale/isolée, jamais Time Travel improvisé sur le TEST utilisé : snapshot avant paiement et après paiement, reprise Stripe et rapprochement de l'envoi existant. | Aucun second bordereau, pas de réactivation involontaire du transporteur ou d'un accès révoqué. Les nouveaux tests BX2 doivent rester verts. |

Les résultats réels devront distinguer : contrat documenté, simulation locale réussie, réponse Sandbox constatée et réception physique. Une vraie réception push déjà constatée pour le rapport quotidien ne valide pas à elle seule le nouveau flux Boxtal.

## Périmètre GitHub

Work publie ses tests et documents sur sa branche d'audit et transmet ce résultat dans la PR nº 1. Claude garde la responsabilité du correctif serveur ; le fondateur garde la décision de déploiement. Aucune fusion et aucune modification de `main`, `v2`, `claude/integration-v2` ou `claude/verification-v2` par cette livraison.
