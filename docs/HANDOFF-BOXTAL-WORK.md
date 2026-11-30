# Transmission à Claude — contre-audit Boxtal c9bbf2b

29 novembre 2026. Base exacte : `c9bbf2b582b9f9a9159d049d348e54bb61fd645a`. Branche Work : **`work/audit-boxtal-c9bbf2b`**. [Rapport et preuves](CONTRE-AUDIT-BOXTAL-WORK.md).

**NO GO pour intégrer cette livraison dans Cloudflare TEST en l'état.** Les corrections demandées concernent le backend unique de Claude. Work n'a modifié ni runtime, ni migration, ni STUDIO, ni dépendance. Les quatre nouveaux fichiers sont indépendants dans `tests/review/` ; les B01–B23 et anciens contre-audits sont inchangés.

## Corrections à reprendre

| Lot | Fichiers / fonctions concernés | Critère d'acceptation |
| --- | --- | --- |
| BX-R1 | `routes.mjs` webhook ; `boxtal.mjs` garde ; opérations `shipping.mjs` | Événement Sandbox refusé sans effet en environnement interdit. Définition cohérente de « Coupé » pour mutations, lectures et événements antérieurs. Tests par route directe. |
| BX-R2a/b | `shipping.mjs` : `applyBoxtalEvent`, `say`, création et relève ; notifier/outbox | Transition et intention de notification durables ensemble. Panne avant/après chaque lot et réponse perdue : une notification éventuelle, jamais zéro définitif ni deux. Étendre la réparation B23 aux bordereaux. |
| BX-R3 | `applyTracking`, `labelView`, état de suivi | Pas de régression après événement ancien ou concurrent ; protection SQL au commit. Politique pour dates absentes/égales et retour après livraison. Pas d'annulation redevenue possible ni d'e-mail « en route » tardif. |
| BX-R4 / R4b | `ensureSubscriptions`, état durable de coordination | Deux invocations et réponses perdues : au plus une souscription ACTIVE par événement/destination/application. SUSPENDED traité explicitement ; cohérence du secret lors de sa rotation. |
| BX-R5a/b | `parseQuote`, simulation STUDIO | Prix absent/invalide ou devise incompatible : aucune marge calculée comme certaine. Tarifs client inchangés. |
| BX-R6 | `applyTracking`, identité de `parcel_incident` | Une seule alerte pour le même incident sans date, même après webhook puis plusieurs relèves ; nouvel incident réel détectable après résolution. |
| BX-R7 | `restoreDatabase`, procédure de récupération, garde de création | Copie ancienne activée : nouveaux achats bloqués jusqu'au rapprochement. Aucun second achat automatique pour une étiquette créée après la copie. Commandes, preuves et accès conservés. |

Les dix tests rouges expriment ces critères. Reprendre leurs assertions sans modifier les attentes pour obtenir du vert. Si le contrat choisi modifie nécessairement l'enveloppe d'une réponse, documenter ce changement et coordonner l'adaptation du banc ; conserver l'invariant métier et la séquence de panne/concurrence.

Compléments de contrat à traiter : clés v1/v3 pour cotation, éligibilité Chrono2ShopDirect, signature réelle, relais fermés, rotation du secret de souscription et possibilités de rapprochement par identifiant externe. Les sources officielles sont maintenant vérifiées directement ; corriger les paragraphes de BOXTAL.md qui les qualifient encore d'hypothèses issues de SDK tiers, sans transformer les incertitudes restantes en garanties.

## Coordination avec Work

Work prend en charge ultérieurement le libellé de transporteur dans la boutique et la carte, une fois les choix serveur stabilisés. Le transporteur domicile doit être cohérent entre catalogue, devis, récapitulatif et suivi. La proposition [MapLibre + OpenFreeMap](CARTE-RELAIS-PROPOSITION-WORK.md) consomme les champs optionnels v1.6 ; elle n'introduit aucun backend concurrent.

Les valeurs colis par défaut ne correspondent pas aux déclarations du fondateur : sachet 55 × 45 cm ; poids emballés S ~711 g, M ~821 g, L ~872 g ; épaisseur 10 cm seulement estimative. Prévoir confirmation explicite dans STUDIO avant interprétation des tarifs. Conserver les prix client validés. Aucune nouvelle information d'inventaire n'est activée par cet audit.

Ajouter les nouvelles suites à la CI Linux/Windows lors de la correction. Les dépendances n'ont pas changé et les audits npm sont à zéro ; ne pas ajouter de paquet pour résoudre un problème d'ordonnancement transactionnel. Toute modification commune de package/lock reste coordonnée.

## Commandes PowerShell — vérification locale uniquement

Depuis un clone existant du dépôt, avec un dossier voisin `sayless-audit-boxtal` encore libre. Ces commandes créent un worktree détaché ; elles ne modifient pas les branches `main` ou `v2`, et ne déploient rien. Aucun secret Cloudflare/Stripe/Boxtal n'est nécessaire.

```powershell
$ErrorActionPreference = 'Stop'
function Assert-Exit([string]$Step) {
  if ($LASTEXITCODE -ne 0) { throw "$Step a échoué (code $LASTEXITCODE)." }
}
git fetch origin work/audit-boxtal-c9bbf2b
Assert-Exit 'Récupération de la branche audit'
$auditCommit = (git rev-parse refs/remotes/origin/work/audit-boxtal-c9bbf2b).Trim()
Assert-Exit 'Lecture du commit'
git worktree add --detach ..\sayless-audit-boxtal $auditCommit
Assert-Exit 'Création du worktree local'
Set-Location ..\sayless-audit-boxtal
git rev-parse HEAD
git rev-parse HEAD^

$env:WRANGLER_SEND_METRICS = 'false'
npm ci --ignore-scripts --no-audit --no-fund
Assert-Exit 'Installation'
npm test
Assert-Exit 'Tests principaux et contrôles commerciaux'
foreach ($suite in @(
  'test:review', 'test:review:v13', 'test:review:v14', 'test:review:risks',
  'test:review:push', 'test:review:push2', 'test:review:push3',
  'test:review:apple', 'test:review:d1', 'test:webauthn:bibliotheque'
)) {
  npm run $suite
  Assert-Exit $suite
}
node --test tests/review/boxtal-integrity.test.mjs
Assert-Exit 'BX-A1 à BX-A5'
node --test tests/review/boxtal-migrations.test.mjs
Assert-Exit 'BX-A6, Wrangler exclusivement local'

npm run build:storefront
Assert-Exit 'Build boutique'
# Origine de compilation de recette, aucun appel ni déploiement vers cette adresse.
$env:SAYLESS_TEST_ORIGIN = 'https://sayless-boutique-test.pages.dev'
npm run build:storefront:test
Assert-Exit 'Build boutique TEST fermée'
npm run check:cloudflare
Assert-Exit 'STUDIO, Worker dry-run et Pages Functions'
node scripts/check-free-plan.mjs
Assert-Exit 'Limites statiques gratuites'
npm audit --json
Assert-Exit 'Audit complet'
npm audit --omit=dev --json
Assert-Exit 'Audit hors développement'
```

Le parent de la première livraison d'audit doit être `c9bbf2b582b9f9a9159d049d348e54bb61fd645a`. Vérifier le SHA de la livraison sur GitHub avant comparaison. Les tests supplémentaires n'ont pas encore de preuve Windows au moment de ce rapport.

Exécuter ensuite séparément les critères actuellement en échec :

```powershell
node --test tests/review/boxtal-open-issues.test.mjs
$auditResult = $LASTEXITCODE
Write-Host "Code de sortie BX-R : $auditResult"
```

**Sur la base c9bbf2b : dix tests échouent, code 1 attendu.** Un arrêt du banc, une erreur d'import ou un autre nombre d'échecs n'est pas une reproduction suffisante : comparer les diagnostics au journal livré. Après les corrections de Claude, les dix tests doivent réussir avec code 0, en plus de toutes les autres suites. Ne pas utiliser un code 1 comme feu vert de déploiement.

## Recette externe à préparer après correction et autorisation

Elle reste à exécuter par le fondateur dans l'environnement TEST isolé ; aucune étape distante n'a été réalisée dans cet audit.

- Confirmer le SHA, le Worker/D1/KV TEST existants, les secrets Sandbox et le mode initial off. Sauvegarder sans publier de copie ni régénérer les clés VAPID ou les passkeys.
- Confirmer l'éligibilité de l'offre et les dimensions/poids. Vérifier Basic v3, puis la cotation v1 et sa devise avec les bonnes clés. Capturer uniquement des réponses de recette expurgées.
- Activer les deux souscriptions ; constater leurs identifiants et leur état ACTIVE, vérifier le secret réellement utilisé et l'absence de doublons après deux appareils/reprise réseau.
- Créer uniquement l'expédition Sandbox autorisée, vérifier relais, bordereau et suivi ; aucun achat production. Simuler réponse perdue et rapprochement sans recréation.
- Recevoir un webhook réel, confirmer son encodage HMAC, l'acquittement en moins de deux secondes, sa reprise et son idempotence. Observer l'ordre des événements.
- Vérifier notifications Discord, acceptation puis réception iPhone, e-mail TEST ; absence de coordonnées client dans Discord/Apple. Observer plusieurs relèves d'un même incident.
- Mesurer CPU et quotas Cloudflare Free, conserver les historiques et vérifier la récupération sur une base locale isolée. Ne pas restaurer la base TEST en activité pour cette recette.

Publier les résultats sur la PR nº 1 avec le nouveau SHA. Work pourra alors refaire un contre-audit ciblé ; aucune fusion ni activation externe n'est implicite dans ce document.
