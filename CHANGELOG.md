# Notes de version

Les nouveautés de chaque version de StackDroid. L'app les affiche une fois après une mise à jour
(**Réglages → Quoi de neuf**).

## 1.20.1 — 2026-12-27

- **Dossier du téléphone synchronisé** : un fichier modifié ou supprimé pile pendant la copie est maintenant repris à la vérification suivante. Avant, ce changement pouvait passer inaperçu.

## 1.20.0 — 2026-12-27

- **StackDroid se met à jour depuis l'app.** Une notification et un bandeau en haut de l'onglet **Apps** annoncent la nouvelle version. **Télécharger et installer** récupère le bon fichier pour l'appareil, le contrôle, puis Android demande de confirmer. Un téléchargement coupé reprend où il en était.
- **Vos données d'abord** : si une version est signée avec une autre clé, StackDroid le dit avant de télécharger et ne propose pas de l'installer.
- **Plus facile à trouver** : **Mise à jour de StackDroid** est maintenant en haut des **Réglages**.

## 1.19.0 — 2026-12-27

- **Sauvegarde complète automatique, chaque semaine** : la nuit, quand l'appareil est en charge, avec les deux dernières gardées. Un interrupteur suffit, dans Réglages → Sauvegardes.
- **Envoi facultatif vers votre NAS** (TrueNAS avec l'app WebDAV, Nextcloud…) ou un stockage S3, au choix en Wi-Fi seulement ou aussi en réseau mobile. Sans réseau, l'envoi se fait plus tard ; là aussi, les deux dernières sont gardées.
- **Les sauvegardes ne sont plus cachées** : tout en haut des Réglages avec leur état, et proposées sur la page Apps tant que rien n'est sauvegardé en entier. L'envoi en ligne a son propre bloc, avec les étapes pour TrueNAS.

## 1.17.0 — 2026-12-26

- **La synchronisation est dans l'onglet Partage**, à côté de Wi-Fi et Internet : un bouton **Synchro** par app, son état juste en dessous, et vos appareils reliés sur la même page. Plus besoin d'ouvrir les outils avancés.
- **Tout synchroniser** : toutes vos apps d'un coup avec l'autre appareil. Celles qui ne sont que là-bas arrivent ici, et si une app est déjà des deux côtés, StackDroid demande quelles données garder.
- **Wi-Fi seulement, ou Wi-Fi et mobile**, au choix sur chaque appareil. Hors Wi-Fi, la synchronisation se met en pause et reprend toute seule. Si vous démarrez une app ouverte sur l'autre appareil, vous choisissez : utiliser le réseau mobile cette fois, ou ouvrir la dernière copie.

## 1.14.0 — 2026-12-26

- **L'avancement s'affiche en pourcentage à la création d'une app**, dans la liste et dans sa fiche : téléchargement et extraction de l'image, étapes du Dockerfile, récupération du code, paquets npm. Une stack affiche l'avancement de l'ensemble et de chaque service.
- **Pareil pour la synchronisation**, sur les deux appareils : installation de l'app là-bas, puis première copie (« 42 %, 672 Mo sur 1,6 Go »). Une copie interrompue reprend où elle en était.

## 1.13.1 — 2026-12-26

- **Synchronisation : Démarrer marche aussi pendant la première copie.** L'app se ferme sur l'autre appareil, ses dernières données arrivent, puis elle s'ouvre toute seule ici. Avant, StackDroid répondait « Première copie en cours » et il fallait l'arrêter à la main là-bas.
- Une app dont les données ne sont pas encore toutes arrivées ne démarre plus à vide si l'autre appareil devient injoignable.

## 1.13.0 — 2026-12-26

- **Relier deux appareils avec un QR code** : **Partage → Outils avancés → Autres appareils**, affichez-le sur l'un et scannez-le avec l'autre. La liaison chiffrée se met en place toute seule dans les deux sens, sans nom de domaine ni serveur à vous. Le QR code ne sert qu'une fois, pendant 5 minutes, et ne contient pas le token.
- **La liaison revient toute seule** au démarrage de StackDroid et après un changement de réseau. Chaque appareil teste s'il joint l'autre, et l'écran indique lequel a établi la liaison et si elle répond.
- **Synchronisation** : bouton **Scanner son QR code** dans les réglages de l'app.
- **Corrigé** : si l'autre appareil s'éteignait alors que l'app y était ouverte, elle refusait parfois de démarrer ici (« Ouverte sur… »).

## 1.12.0 — 2026-12-26

- **Une vraie sauvegarde complète.** **Réglages → Sauvegardes → Tout sauvegarder** met dans un seul fichier tout ce que contient StackDroid, sans limite de taille : code et fichiers des apps (même liées à un dépôt Git), conteneurs entiers et leurs données, stacks, bases PostgreSQL, langages installés, dossier du Terminal, réglages, comptes et mots de passe.
- **Copie fiable** : chaque app s'arrête le temps de sa copie, puis redémarre toute seule. Le fichier est ensuite relu en entier avant d'être déclaré bon, et ce qui n'a pas pu être copié est affiché.
- **Tout restaurer** : après une réinstallation ou sur un autre appareil, StackDroid redevient exactement comme avant, sans rien retélécharger. La sauvegarde est contrôlée avant de toucher à quoi que ce soit, et l'état d'avant est gardé : on peut y revenir.
- **Ajouter ce qui manque** : reprendre seulement les apps absentes, avec leurs données.
- **Fichiers de plusieurs Go** : enregistrement, import et envoi en ligne (chiffré) ne passent plus par la mémoire.
- **Sauvegarde légère de chaque jour** : elle est maintenant appelée ainsi, et les dossiers `build`, `dist` ou `node_modules` placés dans un volume ne sont plus oubliés.

## 1.11.1 — 2026-12-26

- **Affichage corrigé dans « Nouveau conteneur »** : les noms de fichiers longs ne débordent plus de leurs cartes, les cartes occupent toute la largeur, la coche est alignée avec son texte et les textes ne touchent plus les cartes.
- **Même nettoyage sur les autres écrans**, tablette et téléphone : flèche des listes, icônes des onglets, cases à cocher, titres décalés, marges des cartes et boutons sous les journaux.

## 1.11.0 — 2026-12-26

- **Une même app sur deux appareils, toujours à jour.** Dans les réglages d'une app, **Synchronisation** : collez le lien de l'autre appareil, l'app et ses données y sont installées, puis chaque changement est envoyé tout seul, base de données comprise (SQLite, PostgreSQL, volumes des conteneurs et des stacks).
- **Ouverte sur un seul appareil à la fois** : la démarrer sur le téléphone la ferme sur la tablette et reprend les toutes dernières données. Si l'autre appareil est injoignable, l'app démarre avec sa dernière copie et se remet à jour au retour.
- **Rien n'est écrasé en silence** : si les deux copies ont changé sans se voir, StackDroid demande lesquelles garder. Les autres sont mises de côté et peuvent être reprises.
- **Liaison directe et chiffrée entre vos appareils**, en Wi-Fi comme en 4G, sans compte, sans autre application et sans réglage de la box, grâce à **iroh** (logiciel libre). **Partage → Outils avancés → Autres appareils → Lien de cet appareil**. Si une connexion directe est impossible, un relais public transporte les données chiffrées sans pouvoir les lire.
- **Autres appareils** : un nouveau lien pour un appareil déjà ajouté met son adresse à jour au lieu de le refuser.

## 1.10.1 — 2026-12-26

- **Antigravity s'installe de nouveau.** Google a renommé le programme dans son archive (version 2.43.1), et la création du conteneur s'arrêtait juste après le téléchargement, sans explication. L'ancien et le nouveau nom sont acceptés, et si le programme reste introuvable, le journal dit pourquoi.

## 1.10.0 — 2026-12-22

- **Interface simplifiée.** Quatre onglets remplacent le menu d'une vingtaine d'entrées : **Apps**, **Partage**, **Terminal** et **Réglages**. Les fonctions rares sont rangées sous « Outils avancés » ; aucune n'a disparu.
- **Accueil plus clair** : l'état de chaque app en toutes lettres, un bouton **Ouvrir**, un bouton démarrer ou arrêter. La recherche n'apparaît qu'à partir de six apps, et une pastille signale celles qui ont un problème.
- **Partage** : le Wi-Fi et Internet s'activent app par app au même endroit, avec l'adresse à copier.
- **Fiche d'une app allégée** : Logs, Fichiers, Réglages et Plus. Dans les réglages, l'essentiel d'abord, le reste dans des sections à ouvrir.
- **Ajouter** ne pose plus qu'une question : une app toute prête, mon code, ou une image Docker.
- **Stacks : le docker-compose.yml se modifie.** L'aperçu montre ce qui va changer ; seuls les services touchés sont recréés, et les données sont toujours gardées, même si un volume est partagé ou un service renommé.
- **Stacks : la mise à jour fonctionne vraiment.** Le fichier est relu, les images publiées à nouveau sont retéléchargées, les services construits sur le téléphone sont reconstruits, et le résultat (ou l'erreur) s'affiche service par service. **Tout reconstruire** recrée tous les conteneurs.
- **Un nom supprimé est libre tout de suite**, pour une app comme pour une stack, même supprimée en pleine installation. S'il reste d'anciennes données, StackDroid demande s'il faut les reprendre ou repartir de zéro (elles sont alors mises de côté, pas effacées).
- **La liste des apps ne se perd plus** si le téléphone s'éteint pendant un enregistrement : la dernière bonne copie est reprise, et le fichier abîmé est gardé.
- **Les sauvegardes restaurent tout** : tâches planifiées, batterie, débogage, source du projet, secrets et stacks étaient oubliés.
- **Redémarrage automatique** : une app dont la relance échoue est marquée « plantée » au lieu de rester « redémarrage » pour toujours, et une commande introuvable ne laisse plus un état faux.
- **Projets dans un sous-dossier** : tâches planifiées, terminal et mesures utilisent le bon dossier. Les dépendances PHP, Ruby, Go, Rust et Java sont réinstallées quand une mise à jour les change.
- **Batterie** : une app démarrée à la main pendant une pause n'est plus arrêtée aussitôt.
- **Écrans qui se mélangeaient** : quitter un écran pendant son chargement n'écrase plus le suivant, et sélectionner du texte dans les logs n'est plus interrompu.
- **Page ouverte sans token** : elle ne se bloque plus elle-même 10 minutes à force d'essayer ; un mauvais token est signalé clairement.

## 1.9.11 — 2026-12-14

- **Sécurité : le token ne passe plus jamais dans une adresse.** Il n'est accepté que dans l'en-tête `Authorization: Bearer`. Les flux en direct (événements, logs, terminal) utilisent une clé dérivée du token qui ne permet que de les lire : si l'adresse fuit (historique, proxy, journaux), elle ne permet de rien piloter. Les scripts qui appelaient l'API avec `?token=` doivent passer à l'en-tête.
- **Sécurité : trop de mauvais tokens et l'appareil est bloqué 10 minutes.** Après 10 tokens refusés en 10 minutes, un même client reçoit une erreur 429, même s'il finit par donner le bon token. Derrière le tunnel ou le proxy, c'est l'adresse du vrai visiteur qui compte : les autres appareils ne sont pas bloqués.

## 1.9.10 — 2026-12-13

- **Le bureau ne se perd plus quand on quitte StackDroid** (par exemple pour valider la double authentification Google) : chaque bureau a maintenant sa propre fenêtre dans les apps récentes, et rouvrir StackDroid par son icône ne le ferme plus. Le bouton **StackDroid** de la barre revient à l'app en gardant le bureau ouvert.
- **Antigravity n'est plus relancé de zéro en arrière-plan** : il lance moins de processus, et sur Android 12 et plus le bureau explique une fois comment lever la limite d'Android qui fermait ses programmes (Options pour les développeurs → « Désactiver les restrictions des processus enfants »). Les logs de l'app le signalent aussi si ça arrive.

## 1.9.9 — 2026-12-13

- **Des bureaux graphiques pour d'autres apps qu'Antigravity** (catalogue, catégorie **Bureau**) : **Bureau Debian** (un ordinateur Debian complet : bureau XFCE, terminal, fichiers, Firefox), **Firefox**, **LibreOffice**, **GIMP**, **Inkscape** et **Audacity**. Ils s'ouvrent comme Antigravity (bouton **Bureau** dans l'app, ou **Navigateur**), avec le son des haut-parleurs et le micro.
- **À votre façon** : à l'installation, ajoutez des logiciels Debian (ex. « vlc ») et, pour le Bureau Debian, choisissez un programme à afficher en plein écran au lieu du bureau complet. Modifiable ensuite dans les Réglages de l'app (variables PACKAGES et DESKTOP_APP).
- Plusieurs bureaux peuvent tourner en même temps : chacun reçoit son propre écran, son port web et ses ports de son.
- Antigravity utilise maintenant ce bureau commun (touchez **Recréer** pour en profiter).

## 1.9.8 — 2026-12-13

- **Bureau pensé pour le tactile** : un doigt fait défiler (avec élan, comme sur la tablette), un toucher clique, un appui long fait un clic droit, et **appui long puis glisser** sélectionne du texte ou déplace une fenêtre. Deux doigts : toucher = clic droit, pincer = loupe (bouton « Vue entière » pour revenir). Clavier et souris gardent le même fonctionnement.
- **Son du bureau : haut-parleurs et micro de la tablette**. Le son d'Antigravity (et de Firefox) sort par l'appareil ; le bouton **Micro** de la barre envoie le micro au bureau (autorisation demandée une fois, coupé dès que le bureau quitte l'écran). **Son** coupe ou remet le son. Après **Recréer**.
- **Vrai logo des apps** : Antigravity affiche son logo officiel dans la liste, la fiche et le raccourci de l'écran d'accueil (après **Recréer**). Tout conteneur peut fournir le sien dans /usr/share/pixmaps/stackdroid-icon.png.

## 1.9.7 — 2026-12-13

- **Bureau d'Antigravity : la fenêtre remplit tout l'écran**. Elle ne reste plus dans un coin quand le bureau prend la taille de la tablette, et se réajuste après une rotation. Sa barre de titre en double disparaît. À faire une fois : **Recréer** l'app Antigravity.
- **Serveur MCP GitHub d'Antigravity** : il ne s'arrête plus sur « docker is not installed ». Un vrai Docker est impossible sans root sur Android, alors la commande `docker run … ghcr.io/github/github-mcp-server` lance le même serveur, installé directement dans le conteneur (dernière version), avec votre jeton GitHub.

## 1.9.6 — 2026-12-13

- **Raccourcis d'apps sur l'écran d'accueil** : dans la fiche d'une app, le bouton « Écran d'accueil » pose une icône de cette app sur l'écran d'accueil d'Android (seulement pour les apps que vous choisissez). Un appui sur l'icône démarre l'app si elle est arrêtée, attend qu'elle soit prête, puis l'ouvre (son interface web, ou la visionneuse VNC intégrée quand l'app en a une, comme Antigravity). Si l'app ne démarre pas, sa fiche s'ouvre sur les logs. Le raccourci d'une app supprimée est grisé.

## 1.9.5 — 2026-12-13

- **Bureau d'Antigravity dans l'app, sans navigateur** : bouton **Bureau** dans la fiche de l'app (et l'icône à droite dans la liste). StackDroid a maintenant son propre visualiseur VNC : plus besoin de passer par noVNC et le navigateur, qui reste disponible en secours (bouton **Navigateur**).
- **Image nette, à la taille de l'écran** : le bureau prend la taille de l'écran en pixels réels (fini l'image floue et agrandie sur tablette) et suit la rotation. L'interface d'Antigravity, de Firefox et des fenêtres est mise à l'échelle (variable `SCALE`, 2 par défaut) pour garder un texte lisible ; le bouton **Taille** l'agrandit ou la réduit. La page noVNC du navigateur est nette elle aussi.
- **Clavier et souris Bluetooth** : toutes les touches passent (Échap, Tab, flèches, F1…F12, Ctrl, Alt, AltGr, accents du clavier AZERTY), la souris a ses trois boutons, sa molette et la forme du curseur du bureau. Sans clavier physique : clavier de l'écran, Échap, Tab, Ctrl, Alt et Coller dans la barre du haut ; au doigt, toucher = clic, appui long = clic droit, deux doigts = molette.
- À faire une fois : **Recréer** l'app Antigravity (onglet Conteneur) pour avoir le nouveau bureau.

## 1.9.4 — 2026-12-13

- **Google Antigravity dans le catalogue** : la vraie application graphique de Google (agents de code IA) s'installe en un geste (Catalogue → Développement) et s'affiche dans le navigateur du téléphone. StackDroid construit son conteneur sur le téléphone avec l'archive officielle de Google pour arm64, et un bureau virtuel l'affiche (port 6080, mot de passe dans la variable VNC_PASSWORD de l'onglet Réglages de l'app). Connectez-vous avec « Continue with Google ». Vos projets et votre connexion sont gardés, « Recréer » installe la dernière version.
- **Logs : les adresses web sont cliquables** et s'ouvrent dans le navigateur du téléphone (par exemple le lien de connexion Google d'Antigravity, si Firefox ne suffit pas dans le conteneur).
- **APK compilé sur votre propre machine** : nouveau workflow « APK Android (mon runner) », lancé à chaque push sur main sur votre runner GitHub auto-hébergé.

## 1.9.3 — 2026-12-05

- **L'installation ne reste plus bloquée sur « Build »** : un build qui réussit mais ne rend pas la main (par exemple Vite 8 avec un plugin qui garde quelque chose ouvert, « ✓ built in … » puis plus rien), ou qui laisse un processus en arrière-plan, n'empêche plus l'installation de se terminer. L'app démarre alors toute seule et la fiche ne reste plus sur « installation… » avec les boutons grisés. Ce qui traînait est arrêté et noté dans les logs. Un build vraiment en échec reste une erreur, et une commande totalement inactive pendant 10 minutes est arrêtée avec un message clair au lieu de bloquer pour toujours.

## 1.9.2 — 2026-12-05

- **Le nom d'une app supprimée peut être réutilisé** : « Supprimer » libère toujours le nom, même sans effacer les fichiers (ils sont mis de côté dans ~/.droidnode/deleted) et même pendant une installation en cours. Recréer une app ou un conteneur du même nom ne bloque plus sur « Le dossier … existe déjà ». Un conteneur recréé sous le même nom reprend ses volumes.

## 1.9.1 — 2026-12-05

- **Statut toujours juste dans la fiche d'une app** : l'état sous le nom (« en ligne », « mise à jour… », « installation… »), la pastille, les boutons et les services se mettent à jour en direct. Avant, la fiche gardait l'état du moment où elle avait été ouverte, par exemple « mise à jour… » alors que l'app tournait déjà. Pendant une opération, Démarrer, Redémarrer et Mettre à jour sont grisés.
- **Dépôts imparfaits acceptés** : projet rangé dans un sous-dossier, pas de script start (preview, serve, dev, ou site construit servi par StackDroid), Vite qui ignore PORT, serveur sur « localhost » en IPv6. Voir « Dépôts imparfaits » dans le README.

## 1.9.0 — 2026-11-30

- **Conteneur depuis votre dépôt Git** : ＋ → Conteneur → « Mon dépôt Git ». Choisissez un de vos dépôts (ou collez son adresse) : son Dockerfile est construit directement sur le téléphone (FROM, RUN, COPY, multi-étapes, arguments de build…), avec chaque étape suivie en direct. Un docker-compose.yml du dépôt crée une stack, ses services « build: » compris. « Mettre à jour depuis Git » récupère les nouveaux commits et reconstruit.
- **Dossiers du téléphone dans un conteneur** : « Monter un dossier du téléphone » (création du conteneur ou onglet Conteneur) ouvre un explorateur (stockage interne, Téléchargements, Documents, carte SD…). Tout le contenu du dossier est visible et modifiable dans le conteneur, sans copie, par exemple dans /mnt/documents.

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
