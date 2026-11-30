# Preuves — contre-audit Boxtal Sandbox

29 novembre 2026, commit c9bbf2b582b9f9a9159d049d348e54bb61fd645a.

[Rapport](../../CONTRE-AUDIT-BOXTAL-WORK.md), [transmission et commandes](../../HANDOFF-BOXTAL-WORK.md).

Ces journaux proviennent de bases locales éphémères et de services simulés. Ils ne contiennent pas de données du compte Cloudflare ou de clients. Les chemins de travail absolus ont été remplacés par `<workspace>`. Les couleurs ANSI et espaces de fin de ligne ont été retirés ; les erreurs d'assertion sont conservées.

| Fichier | Portée |
| --- | --- |
| [results.json](results.json) | Résultats synthétiques : 338 tests verts, 10 rouges, plus 13 contrôles commerciaux |
| [baseline-results.json](baseline-results.json) | Codes de sortie et durées des 17 étapes existantes |
| [npm-test.txt](npm-test.txt) | Frontend, inventaire, backend avec B01–B23, intégration et commerce |
| [new-integrity.txt](new-integrity.txt) | BX-A1 à BX-A5 : 5/5 |
| [new-migrations.txt](new-migrations.txt) | BX-A6 : 1/1, vrai CLI Wrangler exclusivement local |
| [new-open-issues.txt](new-open-issues.txt) | Dix critères BX-R échoués, diagnostics et traces complets |
| [ci-summary.json](ci-summary.json) | Jobs Windows/Ubuntu du commit audité, extraits de résultats et SHA ; nouveaux tests absents de ces jobs |
| [audit.txt](audit.txt), [audit-prod.txt](audit-prod.txt) | Audits npm JSON complets, zéro vulnérabilité |
| [build-cloudflare.txt](build-cloudflare.txt), [free-plan.txt](free-plan.txt) | STUDIO, Worker dry-run, Pages Functions et limites statiques |
| [official-contract-observations.json](official-contract-observations.json) | Sources primaires publiques, empreintes des réponses et faits vérifiés/incertitudes |
| [unchanged-baseline.json](unchanged-baseline.json) | Empreintes et comparaison byte à byte des tests historiques et dépendances |
| [manifest.json](manifest.json) | Empreintes des fichiers de preuve, hors manifeste lui-même |

Les autres `review-*.txt`, `review.txt`, `webauthn.txt` et `build-*.txt` donnent les résultats complets des étapes nommées. Aucun test existant n'a été assoupli. Les dix tests rouges sont des reproductions des défauts et restent à corriger ; ils ne constituent pas un succès global.
