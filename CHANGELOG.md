# Notes de version

Les nouveautés de chaque version de StackDroid. L'app les affiche une fois après une mise à jour
(menu **Système → Quoi de neuf**).

## 1.9.0 — 2026-11-04

- **Compilations Android et iOS sur votre ordinateur** (menu **Compilations**) : choisissez un dépôt et une branche, l’ordinateur compile (agent `npx github:jemguib-spec/genapk`), l’APK revient sur le téléphone et **s’installe en un geste**. Journal en direct, étapes, annulation, notification de fin. **Aucune minute GitHub Actions consommée.**
- Projets reconnus tout seuls : Capacitor, Expo, React Native, Flutter, Android natif (Gradle), iOS natif (Xcode). APK ou AAB, release signé avec une clé unique gardée sur l’ordinateur. iOS (sur un Mac) : IPA ou **envoi direct sur TestFlight**.
- **Recompiler à chaque commit** d’une branche, sans webhook ni tunnel : l’ordinateur surveille la branche toutes les 5 minutes.
- **Analyse intelligente avant de compiler** : en choisissant un dépôt et une branche, StackDroid reconnaît le type de projet (Capacitor, Expo, React Native, Flutter, Gradle, Xcode, recette), ses versions (Gradle, plugin Android, SDK, Java, NDK, iOS minimum…), dit si l’app se compile pour **Android** et/ou **iOS** (et sinon pourquoi), choisit l’ordinateur qui convient (un Mac pour iOS) et liste ce qui lui manque, **avec la commande pour le corriger** (JDK trop ancien ou trop récent pour Gradle, SDK, NDK, licences, Xcode, CocoaPods, pnpm…).
- **Pourquoi ça a échoué** : une compilation en échec est expliquée tout de suite (Java/Gradle incompatibles, NDK ou licences manquants, mémoire, réseau, package-lock pas à jour, signature Apple, CocoaPods, branche introuvable…), et **« Diagnostiquer avec l’IA »** (Claude, Mistral ou Gemini) analyse le journal et les fichiers du projet pour proposer la correction.
- **Nouveau menu Apps mobiles** : Compiler, Historique, Ordinateurs (outils installés, ce qui est prêt). Aussi dans **+ → App mobile**.
- StackDroid lui-même se compile ainsi (recette `stackdroid-build.json`, qui déclare ses outils : Python, dpkg-deb, readelf, NDK — et explique pourquoi iOS n’est pas possible).

## 1.8.2 — 2026-11-03

- **Assistant IA : clés Mistral et Gemini acceptées**. La longueur exacte de la clé n’est plus imposée (les formats changent) : choisissez le fournisseur, collez la clé, c’est enregistré. Guillemets, « Bearer », espaces et retours à la ligne du copier-coller sont retirés tout seuls.

## 1.8.1 — 2026-11-02

- **Assistant IA : Claude, Mistral ou Gemini**. Choisissez votre fournisseur (clé reconnue toute seule), changez de modèle, et avec plusieurs clés le relais automatique passe au suivant si l’un est en panne, à court de quota ou refuse.
- **Ports occupés expliqués** : au démarrage, une ancienne instance de l’app restée en vie est arrêtée, et un port déjà pris est signalé avec son coupable (autre app, processus, autre app Android). Les erreurs « Address already in use » des logs (ex. port 8090 d’EJBCA) sont expliquées et notifiées.

## 1.8.0 — 2026-11-02

- **Catalogue d’apps en un geste** : Uptime Kuma, n8n, Vaultwarden, Gitea, Home Assistant, File Browser, Adminer, Redis, MariaDB, Mosquitto, Nginx et WordPress, déjà réglés pour le téléphone (image arm64, port autorisé, données gardées, mots de passe générés).
- **Stacks (docker-compose)** : collez ou chargez un fichier docker-compose.yml, tous les services sont créés et démarrés dans l’ordre de leurs dépendances. Chacun joint les autres par son nom (db, redis…), comme avec Docker. Variables ${VAR} demandées, mots de passe générés, avertissements clairs pour ce qui ne s’applique pas au téléphone.
- **Sauvegardes en ligne** : chaque sauvegarde part aussi vers Nextcloud/WebDAV ou un stockage S3 (Amazon, Cloudflare R2, Backblaze B2, MinIO…), chiffrée avec votre phrase secrète. Restauration depuis la liste en ligne, ménage automatique.
- **Batterie** : par app, pause sous un seuil de batterie ou quand le téléphone est débranché, reprise toute seule ensuite.
- **Historique sur 30 jours** : disponibilité (24 h, 7 j, 30 j), processeur et mémoire de chaque app dans l’onglet Activité.
- **Page d’état publique** : une page simple qui montre si vos services sont en ligne, avec 30 jours de disponibilité, à partager en Wi-Fi ou sur Internet.
- **Explorateur SQLite** : l’onglet Base ouvre aussi les bases SQLite de l’app (et des volumes des conteneurs) : tables, lignes, modification, console SQL.
- **Proxy inverse** : un seul port pour toutes les apps (/blog, /api ou nom d’hôte), WebSocket compris, mot de passe, et un seul tunnel Internet pour tout publier.
- **Déploiement depuis l’ordinateur** : `stackdroid deploy` envoie un dossier au téléphone, qui crée l’app ou la met à jour (retour automatique à la version d’avant si elle ne démarre plus).
- **Diagnostic par IA** : dans les logs, « Diagnostiquer » explique pourquoi l’app plante et propose des corrections à appliquer d’un geste (Claude, avec votre clé API Anthropic ; secrets masqués).
- **Débogage Node.js** : inspecteur ouvert dans le processus de l’app, pour Chrome DevTools ou VS Code depuis l’ordinateur.
- **Plusieurs téléphones** : voyez les autres appareils StackDroid et démarrez ou arrêtez leurs apps d’ici.
- **Guide de démarrage** au premier lancement ; menu enrichi (Catalogue, Stacks, Proxy, Page d’état, Autres appareils, Batterie, Assistant IA).

## 1.7.0 — 2026-11-02

- **Un seul « Nouvelle app » pour tous les langages** : Node.js, Python, Rust, Go, PHP, Ruby et Java passent par le même formulaire (＋ → App). Le langage est reconnu dans le code, les modèles de tous les langages sont proposés ensemble avec leur étiquette.
- **Vrai éditeur de code** : coloration syntaxique (Python, JS/TS, JSON, HTML, CSS, SQL, Rust, Go, PHP, Java, C/C++, Ruby, YAML, Markdown…), repli des blocs, parenthèses refermées toutes seules, autocomplétion, recherche et remplacement, thème clair/sombre. Fonctionne sans Internet.
- **Erreurs détectées pendant la frappe** : soulignées dans le code et résumées sous l'éditeur. Python vérifié par pyflakes (noms non définis, imports inutilisés…, en français), JavaScript par Node.js, JSON avec la position exacte, PHP, Ruby, Go et Shell par leurs outils.
- **Logs cliquables** : dans une trace d'erreur, `fichier:ligne` ouvre l'éditeur à la ligne en cause ; les lignes d'erreur sont en rouge.

## 1.6.0 — 2026-11-02

- **Python sans conteneur** : nouvelle « App Python » (Git, archive, dossier ou modèle). Environnement virtuel et pip gérés tout seuls, commande trouvée toute seule (Flask, FastAPI, Django, Procfile, fichier principal), ports détectés, santé, mises à jour, base PostgreSQL. Modèles « Serveur Python » et « API Flask ».
- **Un vrai terminal** : vim, nano, top, couleurs et complétion fonctionnent. Sur le téléphone, dans le dossier d’une app, ou dans un conteneur (en root). Onglets, terminaux qui continuent en arrière-plan, barre de touches (Esc, Tab, Ctrl, Alt, flèches, ^C…), six thèmes dont Graphite et Tokyo Night, pincer pour zoomer, raccourcis au clavier physique.
- **Interfaces web détectées** : chaque port ouvert est testé ; une page web (même en https auto-signé, comme EJBCA) s’affiche avec son titre, un bouton Ouvrir et un partage Wi-Fi port par port. Le partage et l’accès Internet visent d’office l’interface web.
- Accueil : filtre et compteur Python ; menu « Outils → Terminal », « Créer → App Python ».
- Logs sans codes couleur parasites.

## 1.5.0 — 2026-11-02

- **Nouvel accueil** : vue d’ensemble (en ligne, apps Node.js, conteneurs), filtre Tout / Node.js / Conteneurs, recherche dès 5 apps. Chaque app a son icône (Node.js en vert, conteneur en bleu) avec son état, sa source (dépôt, image…) et un bouton pour l’ouvrir dans le navigateur.
- **Installation suivie en direct** : pour une app Node.js comme pour un conteneur, chaque étape s’affiche (récupération du code ou de l’image, téléchargement des couches avec barre de progression, npm install, build, démarrage) avec les dernières lignes des logs. Si le programme s’arrête aussitôt après le démarrage, c’est dit clairement, avec un accès direct aux logs et aux réglages.
- **Menu réorganisé** : Créer, Services, Accès, Entretien ; « App Node.js » et « Conteneur » directement accessibles.
- **Animations** : feuilles qui montent et descendent, glisser vers le bas pour fermer sur téléphone, apparition des apps, onglets et menu animés, retour visuel au toucher. Réduites si le téléphone le demande (accessibilité).
- **Tablettes** : apps en grille, feuilles plus larges ; en paysage, menu toujours visible et fiche d’app en panneau sur le côté.
- **Thème** clair, sombre ou automatique (Système → Apparence).
- Auto-test Android : conteneur busybox (serveur web sur le port 80 décalé).

## 1.4.0 — 2026-11-02

- **Conteneurs** : lancez n’importe quelle image Docker sur le téléphone, sans root ni machine virtuelle : EJBCA, Nginx, Redis, MariaDB, n8n, Uptime Kuma, Alpine, Debian… Touchez ＋ puis « Conteneur », indiquez l’image (ou choisissez-en une proposée), c’est tout.
- **Image vérifiée avant le téléchargement** : version pour votre téléphone (arm64), taille, ports et dossiers de données sont affichés pendant la saisie. Une image qui n’existe pas pour ARM est signalée, avec les variantes publiées.
- **Un conteneur est une app comme les autres** : logs en direct, démarrage automatique, relance en cas de plantage, contrôle de santé, processeur et mémoire, partage Wi-Fi, accès Internet, tâches planifiées, alertes.
- **Données conservées** : les dossiers de données de l’image (volumes) et ceux que vous ajoutez sont gardés quand le conteneur est recréé ou que l’image est mise à jour, et inclus dans les sauvegardes. Un dossier du téléphone peut aussi être partagé avec le conteneur.
- **Mettre à jour l’image** (à la main ou toutes les N minutes), **Recréer le conteneur**, changer d’étiquette dans les Réglages.
- **Terminal dans le conteneur** : `apk add`, `apt-get install`… s’exécutent dans le conteneur.
- **Ajouter** propose d’abord le choix « App Node.js » ou « Conteneur », pour ne pas mélanger les deux.

## 1.3.0 — 2026-11-02

- **Git depuis le téléphone** : l’onglet Git montre vos modifications fichier par fichier, avec ce qui a changé ligne à ligne. Enregistrez-les (commit), envoyez-les (push), annulez un fichier, mettez des changements de côté et reprenez-les plus tard.
- **Fusion** : si le dépôt et le téléphone ont chacun de nouveaux commits, StackDroid les fusionne avant l’envoi. Une mise à jour bloquée par vos modifications peut maintenant les garder.
- **Publier une app** : créez le dépôt GitHub en un geste (ou envoyez vers GitLab, Gitea…) pour une app créée sur le téléphone. « Créer un dépôt Git » suit aussi les versions sans rien publier.
- **Identité des commits** : nom et e-mail réglables dans Comptes Git.
- **Nouvelles sources, sans Git** : archive .zip ou .tar.gz choisie sur le téléphone, archive en ligne (lien « Download ZIP », release…), paquet npm, ou dossier du téléphone.
- **Dossier du téléphone synchronisé** : modifiez le code avec votre éditeur préféré (Acode, VS Code…), StackDroid recopie les changements et redémarre l’app tout seul.
- **Mises à jour sans Git** : nouvelle archive, nouvelle version npm ou nouvelle synchronisation, avec retour automatique à la version d’avant si l’app ne démarre plus. Vos données (data/, .env…) sont gardées.
- **Tâches planifiées** : une commande lancée à heures fixes dans le dossier de l’app (nettoyage, sauvegarde, rapport…), avec historique et sortie. Une tâche en échec est notifiée.
- **Alertes hors du téléphone** : ntfy, Telegram, Discord ou webhook, quand une app plante, ne répond plus, qu’une mise à jour est annulée ou qu’une tâche échoue.
- **Adresse Internet fixe** : avec un tunnel Cloudflare nommé et votre domaine, l’adresse (ex. api.mondomaine.fr) ne change plus.
- **Modules natifs** : si une installation échoue à cause d’un module à compiler (bcrypt, node-sass…), StackDroid propose un remplaçant en JavaScript et l’installe sans toucher à votre code.

## 1.2.0 — 2026-11-01

- **Explorateur de base de données** : nouvel onglet « Base » pour les apps PostgreSQL. Tables avec leur taille, lignes paginées, tri par colonne, filtre sur toutes les colonnes, copie en CSV.
- **Modifier les données** : touchez une ligne pour la modifier ou la supprimer, ou ajoutez-en une, sans écrire de SQL (tables avec clé primaire).
- **Console SQL** : exécutez vos requêtes (plusieurs à la fois), en lecture seule par défaut, avec historique et raccourcis vers chaque table.

- **Fichiers** : nouvel onglet pour parcourir, modifier, créer, renommer et supprimer les fichiers d'une app directement sur le téléphone, avec numéros de ligne, indentation automatique et Ctrl+S.
- **Enregistrer et redémarrer** : un geste pour appliquer une modification à une app en marche.
- **Recherche dans le code** : trouvez un texte dans tous les fichiers de l'app (hors node_modules) et ouvrez la bonne ligne.
- **Protection contre les conflits** : si le fichier a changé ailleurs (mise à jour Git, l'app elle-même) pendant que vous l'éditez, StackDroid vous prévient avant d'écraser.

## 1.1.0 — 2026-11-01

- **Retour arrière automatique** : si une mise à jour Git casse l'app (installation, build, plantage au démarrage ou contrôle de santé en échec), elle revient seule à la version d'avant. Bouton « Revenir à la version précédente » dans l'onglet Git.
- **Contrôle de santé** : StackDroid interroge une page de l'app (ex. /health) et la redémarre si elle ne répond plus.
- **Activité** : processeur et mémoire de chaque app en direct, avec l'historique des 5 dernières minutes.
- **Notifications Android** : plantages répétés, mises à jour réussies ou annulées, app qui ne répond plus, avec le bouton « Redémarrer ».
- **Widget et tuile des réglages rapides** : l'état des apps sur l'écran d'accueil, et StackDroid activé ou coupé depuis le volet des notifications.
- **Accès depuis Internet** : une adresse https publique pour une app en un geste (tunnel Cloudflare, sans compte), protégeable par mot de passe.
- **Mise à jour instantanée** : à chaque git push, l'app se met à jour en quelques secondes (webhook GitHub créé tout seul).
- **Mot de passe sur les partages Wi-Fi.**
- **Secrets** : mots de passe et tokens masqués partout ; lecture du fichier .env du projet.
- **Sauvegardes** : un fichier pour tout (apps, fichiers, bases PostgreSQL, partages, comptes), sauvegarde automatique chaque jour, restauration sur un nouveau téléphone.
- **Modèles** : serveur Node.js, API Express, site statique, API + PostgreSQL, bots Telegram et Discord, prêts en un geste.
- **Logs en direct** et interface mise à jour instantanément.

## 1.0.0 — 2026-10-30

- Première version de l'app Android autonome : Node.js 24, npm et Git embarqués, service permanent, partages Wi-Fi, PostgreSQL intégré, terminal par app.
