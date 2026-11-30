# Preuves — contre-audit Apple Push

Code examiné : `c8e9a33ea5573b423f145db1b2b4feb01281dd0d`, le 28 novembre 2026.

[Rapport et transmission à Claude](../../CONTRE-AUDIT-APPLE-PUSH-WORK.md) : **GO pour mise à jour Cloudflare TEST**, réception réelle et CPU hébergé encore à mesurer. Aucun déploiement réalisé.

| Fichier | Contenu |
| --- | --- |
| `results.json` | Commandes, résultats, empreinte des anciens tests rouges et références CI |
| `baseline-results.json` | Codes de sortie et durées des seize commandes existantes |
| `npm-test.log` | 237 tests et 13 contrôles commerciaux : frontend, inventaire, backend/STUDIO, intégration |
| `review*.log`, `webauthn.log` | Reviews, trois contre-audits push, D1 strict et WebAuthn ; total existant 306 tests |
| `new-integrity.log` | 3 contrôles Work supplémentaires : en-têtes/chiffrement, concurrence au dernier lot, dix appareils/deux canaux refusés |
| `build*.log`, `free-plan.log` | Compilations locales et budgets statiques ; Worker en dry-run uniquement |
| `audit.log`, `audit-prod.log` | Audit npm complet et hors dev : zéro vulnérabilité |

Journaux locaux complets, chemins machine et codes de couleur retirés. Pas de secret réel, adresse client, base distante ni journal d'exploitation. Clés et appareils sont synthétiques, fournisseurs simulés. Le nom du test AP-A1 désigne de vrais objets `Request` construits localement, pas un appel à Apple.

Les deux anciens tests P3-R1a/b sont inchangés et verts ; SHA-256 de leur fichier : `5c27f7deda2c18c9ebba2958f76d579af6235e56edb7619cbf0b703aa40d51ce`.

Pour les contrôles ciblés après `npm ci --ignore-scripts --no-audit --no-fund` sur la branche d'audit :

```powershell
npm.cmd run test:review:push3
if ($LASTEXITCODE -ne 0) { throw 'Régression P3' }
node --test tests/review/apple-push-integrity.test.mjs
if ($LASTEXITCODE -ne 0) { throw 'Contrôle Apple Push en échec' }
```

Ces commandes ne déploient rien. Les fournisseurs réels et Face ID physique ne sont pas certifiés par ces fichiers.
