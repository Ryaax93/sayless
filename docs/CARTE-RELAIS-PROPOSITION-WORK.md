# Carte des relais SAYLESS — proposition Work

29 novembre 2026. **Proposition d'intégration, non implémentée et non déployée dans cet audit.** La boutique et STUDIO conservent leur direction artistique. Le backend Boxtal reste celui de Claude.

## Choix proposé

**MapLibre GL JS avec les tuiles publiques OpenFreeMap**, et les points éligibles fournis exclusivement par l'API SAYLESS/Boxtal. Le fond de carte est indépendant du transporteur ; la validité d'un relais reste vérifiée côté serveur. Des commerces trouvés dans OpenStreetMap ne doivent jamais être substitués à la liste de relais du fournisseur.

OpenFreeMap annonce un usage commercial gratuit, sans clé, inscription ou quota de vues, mais sans garantie de service. Cela correspond au besoin du DROP 01, à condition que **la sélection en liste fonctionne même si la carte ne charge pas**. Aucun hébergement cartographique supplémentaire ni service payant n'est proposé.

| Option | Appréciation pour SAYLESS |
| --- | --- |
| MapLibre + OpenFreeMap | Choix privilégié : style vectoriel personnalisable, indépendant de Boxtal, sans abonnement annoncé ; nécessite une liste accessible et un repli en cas de panne/WebGL absent. |
| Leaflet + fond raster autorisé | Alternative plus simple si le poids du moteur vectoriel dégrade l'iPhone ciblé ; personnalisation du fond moindre et fournisseur de tuiles à choisir explicitement. |
| Carte Boxtal en iframe | Pertinente si le fournisseur impose ultérieurement son composant ; moins de maîtrise visuelle, application/jeton/CSP supplémentaires. Pas nécessaire avec la liste API actuelle. |

Ne pas utiliser par défaut les serveurs publics de tuiles standard OpenStreetMap comme un service commercial garanti. OpenFreeMap est le fournisseur proposé ; afficher les attributions requises OpenFreeMap/OpenMapTiles/OpenStreetMap.

## Présentation et accessibilité

Réutiliser les tokens [SAYLESS existants](DESIGN-SYSTEM.md) : `--ink #151515`, `--pink #f0a6bf`, `--paper #f4f1eb`, titres et textes actuels. Fond cartographique sobre, routes et noms de rues lisibles, repères roses avec contour sombre. La sélection dispose aussi d'un texte et d'une forme distincte ; la couleur seule ne porte aucune information.

Sur mobile : code postal, liste immédiatement utilisable, bouton « Afficher la carte », carte d'environ 280 à 320 px de haut et fiche du relais sélectionné avec adresse complète, horaires connus et action « Choisir ce relais ». Pas de panneau qui bloque le défilement de la page. Sur ordinateur : carte et liste côte à côte. Pas de 3D, rotation inutile ou animation permanente.

La liste HTML porte le choix principal : boutons ou radios explicites, zone tactile d'au moins 44 px, focus visible, annonce sobre du nombre de résultats et du point choisi. Tous les choix restent possibles au clavier et avec VoiceOver, sans manipuler le canevas. Les commandes de zoom et d'ouverture ont un libellé accessible. Retour du focus après fermeture d'une fiche ; aucun piège au clavier. Les animations de déplacement sont désactivées avec `prefers-reduced-motion`.

La distance du contrat est calculée depuis le centre du code postal, pas depuis le domicile : la nommer ainsi ou la masquer. Un horaire absent signifie « Horaires non communiqués », pas « Fermé ». Aucun point fictif ou marqueur par défaut à 0,0.

## Raccordement technique à coordonner

1. Work étend la normalisation de `public/store/api-client.js` pour conserver `position`, `opening_days`, `distance_m`, avec validation stricte des types. Coordonnées non nulles, finies, bornées ; ordre MapLibre `[longitude, latitude]`. Les points sans coordonnées restent dans la liste.
2. Work ajoute le module de carte chargé seulement sur demande dans le parcours relais. Les résultats viennent de `/api/relay-points` ; la carte ne contacte pas directement Boxtal et ne reçoit aucune clé fournisseur.
3. Version MapLibre figée, JS/CSS/worker embarqués dans les ressources de la boutique après coordination de `package.json` avec Claude. La documentation actuelle v6 prévoit un module ESM et un worker séparé : régler son URL locale explicitement. Pas de dépendance CDN exécutée au chargement de toutes les pages.
4. CSP limitée aux origines de tuiles réellement requises ; `worker-src 'self'` pour le worker embarqué. Vérifier images, polices cartographiques et styles sans ajouter `unsafe-eval`. Mesurer poids et fluidité sur l'iPhone du fondateur avant de retenir définitivement le moteur vectoriel.
5. Une sélection transmet uniquement l'identifiant de relais au devis/checkout. Le serveur vérifie toujours offre, destination, fraîcheur et prix. Une carte visible ne constitue pas une preuve de disponibilité du point.
6. Pas de géolocalisation automatique. Une action facultative « Autour de moi » demanderait une permission explicite. Ne pas envoyer identité, adresse, e-mail ou référence de commande au fournisseur de carte. Documenter les requêtes de tuiles, qui exposent notamment l'IP et la zone affichée, dans l'information de confidentialité adaptée.

## Critères de recette

Liste seule ; carte indisponible ; WebGL refusé ; réseau lent ; zéro résultat ; point sans position ; plusieurs points superposés ; changement de code postal pendant une réponse ; retour arrière ; changement de relais après devis ; expiration du cache ; clavier ; VoiceOver ; zoom texte 200 % ; écran 320 px ; réduction des animations. Vérifier que la sélection affichée, celle du devis et celle transmise au serveur restent identiques.

Sources primaires consultées le 29 novembre 2026 : [OpenFreeMap](https://openfreemap.org/), [documentation MapLibre GL JS](https://maplibre.org/maplibre-gl-js/docs/). La disponibilité gratuite annoncée aujourd'hui n'est pas une garantie contractuelle permanente ; la liste protège le parcours contre une indisponibilité du fond.
