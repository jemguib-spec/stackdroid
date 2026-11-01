# Notes de version

Les nouveautés de chaque version de DroidNode. L'app les affiche une fois après une mise à jour
(menu **Système → Quoi de neuf**).

## 1.2.0 — 2026-11-01

- **Explorateur de base de données** : nouvel onglet « Base » pour les apps PostgreSQL. Tables avec leur taille, lignes paginées, tri par colonne, filtre sur toutes les colonnes, copie en CSV.
- **Modifier les données** : touchez une ligne pour la modifier ou la supprimer, ou ajoutez-en une, sans écrire de SQL (tables avec clé primaire).
- **Console SQL** : exécutez vos requêtes (plusieurs à la fois), en lecture seule par défaut, avec historique et raccourcis vers chaque table.

- **Fichiers** : nouvel onglet pour parcourir, modifier, créer, renommer et supprimer les fichiers d'une app directement sur le téléphone, avec numéros de ligne, indentation automatique et Ctrl+S.
- **Enregistrer et redémarrer** : un geste pour appliquer une modification à une app en marche.
- **Recherche dans le code** : trouvez un texte dans tous les fichiers de l'app (hors node_modules) et ouvrez la bonne ligne.
- **Protection contre les conflits** : si le fichier a changé ailleurs (mise à jour Git, l'app elle-même) pendant que vous l'éditez, DroidNode vous prévient avant d'écraser.

## 1.1.0 — 2026-11-01

- **Retour arrière automatique** : si une mise à jour Git casse l'app (installation, build, plantage au démarrage ou contrôle de santé en échec), elle revient seule à la version d'avant. Bouton « Revenir à la version précédente » dans l'onglet Git.
- **Contrôle de santé** : DroidNode interroge une page de l'app (ex. /health) et la redémarre si elle ne répond plus.
- **Activité** : processeur et mémoire de chaque app en direct, avec l'historique des 5 dernières minutes.
- **Notifications Android** : plantages répétés, mises à jour réussies ou annulées, app qui ne répond plus, avec le bouton « Redémarrer ».
- **Widget et tuile des réglages rapides** : l'état des apps sur l'écran d'accueil, et DroidNode activé ou coupé depuis le volet des notifications.
- **Accès depuis Internet** : une adresse https publique pour une app en un geste (tunnel Cloudflare, sans compte), protégeable par mot de passe.
- **Mise à jour instantanée** : à chaque git push, l'app se met à jour en quelques secondes (webhook GitHub créé tout seul).
- **Mot de passe sur les partages Wi-Fi.**
- **Secrets** : mots de passe et tokens masqués partout ; lecture du fichier .env du projet.
- **Sauvegardes** : un fichier pour tout (apps, fichiers, bases PostgreSQL, partages, comptes), sauvegarde automatique chaque jour, restauration sur un nouveau téléphone.
- **Modèles** : serveur Node.js, API Express, site statique, API + PostgreSQL, bots Telegram et Discord, prêts en un geste.
- **Logs en direct** et interface mise à jour instantanément.

## 1.0.0 — 2026-10-30

- Première version de l'app Android autonome : Node.js 24, npm et Git embarqués, service permanent, partages Wi-Fi, PostgreSQL intégré, terminal par app.
