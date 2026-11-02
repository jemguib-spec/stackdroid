# StackDroid

Une app Android qui installe, fait tourner **en arrière-plan** et **met à jour via Git**
vos serveurs Node.js — directement sur le téléphone, **sans Termux ni rien d'autre à installer**.

- Un seul APK : Node.js 24 LTS (compilé pour Android par le projet [Termux](https://termux.dev), dont seuls
  les fichiers sont réutilisés : Termux n'est pas nécessaire), npm et Git (en JavaScript,
  [isomorphic-git](https://isomorphic-git.org)) sont embarqués dedans
- Service permanent avec notification : les serveurs continuent quand l'app est fermée
- Redémarrage automatique en cas de plantage **ou si l'app ne répond plus** (contrôle de santé),
  démarrage avec le téléphone
- Git : clone, mise à jour (pull + npm install + build + redémarrage), branches, mise à jour automatique
  ou **instantanée à chaque push** — et **retour automatique à la version d'avant** si une mise à jour casse l'app
- **Git depuis le téléphone** : différences ligne à ligne, commit, push, mise de côté, fusion, et **publication
  sur GitHub en un geste**
- **Sans Git aussi** : archive .zip / .tar.gz du téléphone ou en ligne, paquet npm, ou **dossier du téléphone
  synchronisé** avec votre éditeur de code
- **Tâches planifiées** (comme cron) et **alertes** hors du téléphone (ntfy, Telegram, Discord, webhook)
- **Adresse Internet fixe** avec votre domaine (tunnel Cloudflare nommé)
- **Accès depuis Internet** en un geste (adresse https, sans compte ni réglage de la box), Wi-Fi local,
  avec **mot de passe** au choix
- **Activité** : processeur et mémoire de chaque app en direct ; **notifications** (plantages, mises à jour),
  **widget** et **tuile** des réglages rapides
- PostgreSQL intégré, **secrets** masqués, fichier `.env` lu, **sauvegarde complète** en un fichier
- **Python sans conteneur** : apps Python (Flask, FastAPI, Django, bots, scripts) lancées directement sur le
  téléphone, environnement virtuel et pip gérés tout seuls
- **Terminal** : un vrai terminal (couleurs, vim, top, nano…) sur le téléphone, dans le dossier d'une app ou
  dans un conteneur, avec barre de touches, onglets et thèmes
- **Conteneurs** : n'importe quelle image Docker (EJBCA, Nginx, Redis, MariaDB, n8n, Alpine, Debian…)
  lancée sur le téléphone **sans root ni machine virtuelle**, supervisée comme une app
- **Modèles** prêts à l'emploi : serveur Node.js, API Express, site statique, API + PostgreSQL, bots Telegram et Discord
- **Explorateur de base de données** (tables, modification des lignes, console SQL)
- **Éditeur de code** intégré : coloration syntaxique (Python, JS/TS, JSON, HTML/CSS, SQL, Rust, Go, PHP, Java,
  C/C++, Ruby, YAML, Markdown…), erreurs soulignées pendant la frappe, traces d'erreur des logs cliquables
- Logs en direct, terminal par app, journal du démon, interface claire/sombre

<p align="center">
  <img src="docs/screenshots/apps.png" width="190" alt="Liste des apps : état, port, processeur et mémoire">
  <img src="docs/screenshots/activite.png" width="190" alt="Activité d'une app : courbes processeur et mémoire, santé">
  <img src="docs/screenshots/modeles.png" width="190" alt="Nouvelle app depuis un modèle">
  <img src="docs/screenshots/internet.png" width="190" alt="Accès depuis Internet par tunnel, avec mot de passe">
</p>

## Installation

1. Sur le téléphone, ouvrez **<https://github.com/jemguib-spec/npm/releases/latest>**.
2. Téléchargez **`stackdroid-arm64-v8a.apk`** (la plupart des téléphones ;
   `armeabi-v7a` pour les anciens téléphones 32 bits).
3. Ouvrez le fichier et autorisez l'installation (« sources inconnues »).
4. Lancez **StackDroid** et acceptez les notifications.

> Si vous aviez installé une version précédente (via Termux, ou l'APK de la release
> `android-latest`), désinstallez-la ou arrêtez-la : elle n'est plus nécessaire.

La première ouverture prend quelques secondes (extraction du moteur Node.js).
Pour une nouvelle version : menu **⋯ → Nouvelle version de StackDroid**, installez l'APK
par-dessus (vos apps et réglages sont conservés si la clé de signature est configurée, voir
« Clé de signature » plus bas).

> Dans le menu **⋯**, touchez **Économie de batterie → Autoriser** : sinon Android peut
> suspendre les serveurs quand l'écran est éteint.

## Ajouter un serveur

Touchez **＋ → App** : un seul formulaire pour tous les langages. Le langage est reconnu dans le code
récupéré (Node.js, Python, Rust, Go, PHP, Ruby, Java : voir plus bas) et les bonnes commandes sont choisies
toutes seules. Sources possibles :

- **Mes dépôts** — après avoir connecté GitHub (bouton **Connecter Git** en haut), choisissez
  un dépôt dans la liste, privés compris ;
- **URL Git** — collez `moi/projet`, `github.com/moi/projet` ou une adresse `https://…`.
  StackDroid vérifie l'accès et propose les branches avant de cloner ;
- **Modèle** — une app prête à modifier, sans dépôt : serveur Node.js, API Express, site statique,
  API + PostgreSQL, bot Telegram (sans dépendance), bot Discord, serveur Python, API Flask (chaque modèle
  indique son langage). Un bot demande son token dans
  **Réglages → Secrets** avant de démarrer ;
- **Archive** — un fichier `.zip`, `.tar.gz` ou `.tgz` choisi sur le téléphone (Téléchargements, Drive…), ou
  l'adresse d'une archive en ligne (lien « Download ZIP » de GitHub/GitLab, archive d'une release ;
  `github.com/moi/projet` suffit). Le dossier racine de l'archive (`projet-main/`) est retiré tout seul ;
- **npm** — le code publié d'un paquet npm (`nom`, `nom@1.2.3`, `@scope/nom`) ;
- **Dossier** — un dossier du téléphone (`/sdcard/Projets/mon-site`, l'accès aux fichiers est demandé
  une fois). Il est **copié** dans StackDroid (le stockage partagé d'Android ne permet pas `npm install`) ;
  avec **Synchroniser automatiquement**, chaque modification faite avec votre éditeur (Acode, Squircle,
  VS Code via un partage…) est recopiée et l'app redémarre. Sur ordinateur, l'app peut aussi tourner
  directement dans le dossier.

Pour une app sans Git, **Mettre à jour** installe la nouvelle archive (à choisir), la dernière version du
paquet npm, retélécharge l'archive en ligne (si elle a changé) ou resynchronise le dossier ; **Vérif. mises à
jour** le fait toutes les N minutes. Comme avec Git : `npm install` si `package.json` a changé, build,
redémarrage, et **retour à la version d'avant** si l'app ne démarre plus. Les dossiers de données de l'app
(`data/`, `db/`, `uploads/`, `storage/`, `.env`, `node_modules`) ne sont jamais écrasés.

Rien d'autre à régler : **Installer** clone, lance `npm install`, puis `npm run build` si le projet en a
un, et démarre l'app, comme sur un ordinateur. Les ports ouverts par l'app sont détectés et affichés
(liens cliquables) ; un port interdit sur Android (< 1024) est déplacé automatiquement : 80 → 8080,
443 → 8443. Un dossier créé sans son parent dans le dossier de l'app (ex. `data/pglite` sur un clone
neuf, `data/` n'étant pas dans Git) est créé avec lui. Le champ **Port** reste disponible pour imposer
`PORT`. Touchez une app pour ses **Logs**, son onglet **Git** et ses **Réglages**.

## Python (sans conteneur)

Touchez **＋ → App**, comme pour Node.js : dépôt Git, archive, dossier du téléphone ou modèle (**Serveur Python**, sans
rien à installer ; **API Flask**). Un projet Python est reconnu tout seul (`requirements.txt`,
`pyproject.toml`, fichiers `.py`, sans `package.json`). StackDroid crée un environnement virtuel (`.venv`) et
lance `pip install`, puis la bonne commande :

- `Procfile` (`web: …`) s'il y en a un ;
- Django : `python3 manage.py runserver 0.0.0.0:$PORT` ;
- FastAPI : `python3 -m uvicorn main:app` ; Flask : `python3 -m flask --app app run` ;
- sinon le fichier principal (`app.py`, `main.py`, `server.py`, `bot.py`…).

Comme pour Node.js : les ports ouverts sont détectés (et 80 → 8080 sur Android), logs en direct, santé,
mises à jour Git (`pip install` si `requirements.txt` change), base PostgreSQL créée d'office si l'app utilise
`psycopg`/`asyncpg`, partage Wi-Fi, accès Internet, terminal dans le dossier de l'app avec le `.venv` actif.

Python (paquets `python` et `python-pip` de Termux) est livré dans l'APK : `python3` et `pip` sont aussi
disponibles dans le terminal du téléphone. Limite : les paquets à compiler en C sans roue (wheel) précompilée
pour Android ne s'installent pas (pas de compilateur sur le téléphone) ; les paquets en Python pur, oui.

## Langages : Rust, Go, PHP, Ruby, Java, C/C++

Node.js et Python sont intégrés à l'APK. Les autres langages se téléchargent **une seule fois, à la
demande** (menu **Langages**, ou automatiquement à l'ajout d'un projet) : ce sont les paquets Android du
projet Termux (Termux n'est pas nécessaire), installés dans l'espace de StackDroid par
`src/termux_install.py` (dépendances résolues, préfixe réécrit comme pour Node.js, Python et PostgreSQL).

| Projet reconnu | Langage | Installation | Build | Lancement |
|---|---|---|---|---|
| `Cargo.toml` | Rust (rustc, cargo, clang) | `cargo fetch` | `cargo build --release` | `./target/release/<nom>` |
| `go.mod` | Go | `go mod download` | `go build` | binaire compilé |
| `composer.json`, `index.php`, `artisan` | PHP + Composer | `composer install` | — | `php -S` / `php artisan serve` |
| `Gemfile`, `config.ru` | Ruby | `bundle install` | — | `rails server` / `rackup` / `ruby app.rb` |
| `pom.xml` | Java 21 + Maven | — | `mvn package` | `java -jar target/*.jar` |

Les ports ouverts sont détectés automatiquement (lus dans `/proc`), une base PostgreSQL est fournie si le
projet utilise un pilote PostgreSQL (sqlx, tokio-postgres, pgx, pg…), et `cargo`, `go`, `php`… marchent
dans le Terminal. **C / C++** (clang, make, cmake) s'installe aussi depuis le menu Langages.

## Terminal

Bouton **terminal** en haut (ou menu **Terminal**, ou onglet **Terminal** d'une app) : un vrai terminal
(pseudo-terminal), où `vim`, `nano`, `top`, `htop`, la complétion et les couleurs marchent.

- **Téléphone** : shell dans le dossier personnel, avec `node`, `npm`, `python3`, `pip` ;
- **App** : dans son dossier, avec ses variables (`PORT`, base, secrets) et `node_modules/.bin` / `.venv` ;
- **Conteneur** : **dans** le conteneur (bash ou sh de l'image, en root) : `apk add`, `apt-get install`…

Plusieurs terminaux en onglets ; ils continuent quand l'écran est fermé (on les retrouve en revenant).
Barre de touches (Esc, Tab, Ctrl et Alt collants, flèches, ^C, symboles), thèmes (Graphite, Tokyo Night,
Dracula, Nord, Phosphore, Clair), pincer pour zoomer. Au clavier physique : Ctrl+Maj+V coller, Ctrl+Maj+C
copier, Ctrl+Maj+T nouvel onglet, Ctrl+Tab onglet suivant, Ctrl+= / Ctrl+− taille.

## Interfaces web détectées

Chaque port ouvert par une app ou un conteneur est testé : s'il s'agit d'une page web (http, ou https même
auto-signé comme EJBCA), la fiche de l'app l'affiche avec le titre de la page, un bouton **Ouvrir** et
**Wi-Fi** pour la rendre accessible aux autres appareils, port par port. L'interface web passe en premier
pour le partage Wi-Fi et l'accès Internet.

## Conteneurs (images Docker)

Touchez **＋ → Conteneur** (ou menu **Conteneurs**) : indiquez une image — `keyfactor/ejbca-ce`,
`nginx:alpine`, `redis`, `ghcr.io/moi/app:1.0`, une adresse `hub.docker.com/r/…`, ou même une commande
`docker pull …` collée telle quelle — ou touchez une des images proposées. **Vérifier** se fait tout seul
pendant la saisie : variante pour le téléphone, taille à télécharger, ports, dossiers de données.
Donnez un nom, c'est tout : **Créer le conteneur** télécharge l'image (progression dans les logs), crée
son système de fichiers et la démarre.

Un conteneur est une app comme les autres : logs en direct, démarrage avec StackDroid, relance en cas de
plantage, contrôle de santé, activité (processeur, mémoire), partage Wi-Fi, accès Internet, tâches
planifiées, alertes, sauvegardes. Ce qui change :

- onglet **Conteneur** : image, version, ports (ouverts ou non), données conservées ;
- **Mettre à jour l'image** : télécharge la nouvelle version publiée (même étiquette, ou une autre
  choisie dans Réglages → Image) et recrée le conteneur ; **Vérif. nouvelle image** le fait toutes les
  N minutes ;
- **Recréer le conteneur** : repart de l'image d'origine ;
- **Volumes** : les dossiers de données déclarés par l'image (`VOLUME`) et ceux ajoutés dans Réglages
  (`/data`, ou `/sdcard/Partage:/srv/partage` pour un dossier du téléphone) sont gardés quand le conteneur
  est recréé ou mis à jour, visibles dans l'onglet **Fichiers** (`volumes/`) et inclus dans les sauvegardes
  (l'image, elle, se retélécharge) ;
- **Terminal** : les commandes tournent **dans** le conteneur (`apk add`, `apt-get install`, `psql`…) ;
- **Réglages** : variables d'environnement et secrets, commande, point d'entrée, utilisateur, port
  principal (celui qu'ouvrent le partage Wi-Fi et l'accès Internet).

Comment : l'image est téléchargée depuis son registre (Docker Hub, ghcr.io, quay.io, tout registre
compatible ; la variante `linux/arm64` — ou `arm/v7` — est choisie toute seule), ses couches sont
extraites dans `apps/<nom>/rootfs`, et **proot** (paquet Termux, inclus dans l'APK) y lance le programme
de l'image en lui faisant croire qu'il est root dans ce dossier. Pas de machine virtuelle : le programme
tourne directement sur le processeur du téléphone.

Limites à connaître :

- l'image doit être publiée pour ARM (`linux/arm64` sur la plupart des téléphones) ; sinon StackDroid
  le dit et liste les variantes disponibles. EJBCA, Nginx, Redis, MariaDB, PostgreSQL, n8n, Node, Python,
  Alpine, Debian… le sont ;
- pas de réseau séparé : les ports du conteneur sont ceux du téléphone (`127.0.0.1`), les conteneurs et
  les apps se joignent directement, et la base PostgreSQL de StackDroid est accessible. Les ports < 1024
  sont interdits sans root : proot les décale de 2000 (80 → 2080, 443 → 2443) ;
- un conteneur = un service (pas de systemd, pas de docker-compose) : pour plusieurs services, créez
  plusieurs conteneurs ;
- plus lent qu'un vrai Docker pour écrire beaucoup de fichiers (installation de paquets), vitesse normale
  ensuite ; pas de limite de mémoire ou de processeur par conteneur ;
- aucune isolation de sécurité : n'installez que des images de confiance.

## Activité, santé et notifications

Onglet **Activité** d'une app : processeur (100 % = un cœur) et mémoire de l'app et de ses
sous-processus, avec les 5 dernières minutes en courbe (touchez la courbe pour lire une valeur),
état du contrôle de santé, dernière mise à jour et événements récents.

**Contrôle de santé** (Réglages → Contrôle de santé, ex. `/health`) : StackDroid interroge cette page
toutes les 30 s ; après 3 échecs de suite (erreur 5xx ou plus de 5 s sans réponse), l'app est
redémarrée. Une app figée, qui tourne sans répondre, est ainsi détectée. Les modèles l'activent d'office.

**Notifications Android** : plantages répétés, app qui ne répond plus, mise à jour réussie ou annulée,
installation ratée, avec un bouton **Redémarrer**. La notification permanente indique le nombre d'apps
en ligne. Ajoutez le **widget StackDroid** à l'écran d'accueil (état de chaque app et mémoire), et la
**tuile StackDroid** aux réglages rapides pour l'activer ou le couper d'un geste.

## Base de données PostgreSQL

StackDroid embarque un vrai PostgreSQL (paquet Termux, comme Node.js). Une app qui utilise un pilote
PostgreSQL (`pg`, `postgres`, Prisma…) et n'a pas sa propre `DATABASE_URL` reçoit automatiquement sa
base et un rôle non superutilisateur : `DATABASE_URL`, `DATABASE_SSL=0` et `PG*` dans son environnement
et dans son Terminal (`psql` y fonctionne). Menu **Bases de données** : état, bases et tailles, adresse à
copier ; **Réglages** d'une app : activer/désactiver sa base. PostgreSQL écoute sur 127.0.0.1:5432
(superutilisateur à mot de passe aléatoire), démarre avec la première app qui en a besoin et est relancé
s'il s'arrête. Supprimer une app « avec ses fichiers » supprime aussi sa base.

### Explorer et modifier la base

Onglet **Base** d'une app (ou bouton **Explorer** du menu **Bases de données**) :

- **Tables** : tables et vues avec leur taille ; touchez-en une pour voir ses lignes (50 par page),
  triez en touchant un en-tête, filtrez sur toutes les colonnes, copiez la page en CSV ;
- **Modifier** : touchez une ligne pour changer ses valeurs (case **NULL** pour vider) ou la supprimer ;
  **＋ Ligne** en ajoute une (les colonnes à valeur par défaut sont remplies par PostgreSQL). Possible
  sur les tables qui ont une clé primaire ;
- **SQL** : console avec historique et raccourcis ; plusieurs requêtes séparées par `;`, chaque
  résultat s'affiche. **Lecture seule** par défaut : décochez pour modifier (une confirmation est
  demandée pour `DROP`, `TRUNCATE` ou un `DELETE`/`UPDATE` sans `WHERE`).

L'explorateur se connecte avec le rôle de l'app : il a exactement ses droits, pas plus. Chaque requête
est limitée à 15 s, et les modifications faites depuis la console sont notées dans les logs de l'app.

## Secrets et fichier .env

**Réglages → Secrets** : mots de passe, tokens, clés d'API. Donnés à l'app comme variables
d'environnement, ils ne sont plus jamais réaffichés (l'API ne renvoie que leurs noms). Le fichier
`.env` du projet est lu aussi ; ordre de priorité : `.env` < variables des Réglages < secrets.

## Fichiers : modifier une app sur le téléphone

Onglet **Fichiers** d'une app : parcourez son dossier, ouvrez un fichier, modifiez-le, puis **Enregistrer et
redémarrer** pour voir le résultat aussitôt.

L'éditeur (CodeMirror 6, livré dans l'APK : il marche sans Internet) offre la **coloration syntaxique** selon
l'extension (Python, JavaScript/TypeScript/JSX, JSON, HTML, CSS, SQL, Rust, Go, PHP, Java/Kotlin, C/C++, Ruby,
YAML, Markdown, TOML, Shell, Dockerfile, `.env`), les numéros de ligne, le repli des blocs, les parenthèses
associées et refermées toutes seules, l'autocomplétion, l'indentation (4 espaces en Python), la
**recherche / remplacement** (loupe ou Ctrl+F, regex possible), l'annulation (Ctrl+Z) et **Ctrl+S**. Il suit le
thème clair ou sombre.

**Erreurs pendant la frappe** : le code (même pas encore enregistré) est vérifié par l'outil du langage, celui
qui l'exécutera. Les erreurs sont soulignées en rouge, les avertissements en orange, avec un repère dans la
marge ; touchez-les pour le message. La barre sous l'éditeur résume (« ✕ 1 erreur — ligne 5 : nom non défini :
valeur ») et va au problème suivant à chaque toucher.

| Fichier | Vérifié par | Ce qui est trouvé |
|---|---|---|
| `.py` | Python + pyflakes (inclus) | syntaxe, noms non définis, imports et variables inutilisés, f-strings vides… (messages en français) |
| `.js` `.mjs` `.cjs` | `node --check` | erreurs de syntaxe (ESM ou CommonJS selon `package.json`) |
| `.json` | StackDroid | virgule en trop, guillemets simples, accolade non refermée… à la bonne position |
| `.php` / `.rb` / `.go` | `php -l` / `ruby -wc` / `gofmt -e` | syntaxe (si le langage est installé) |
| `.sh` | `bash -n` / `sh -n` | syntaxe |

**Depuis les logs** : quand une app plante, les lignes d'erreur sont en rouge et chaque `fichier:ligne` d'une
trace (Python `File "app.py", line 12`, Node.js `server.js:40:5`, Go, Rust, PHP…) est un lien qui ouvre
l'éditeur sur la ligne en cause. Les fichiers hors de l'app (bibliothèque Python, modules internes de Node)
ne sont pas liés.

Le reste de l'onglet :
**Nouveau fichier** crée aussi les dossiers du chemin (`routes/api.js`) ; le bouton **⋯** d'un élément le
renomme, le déplace ou le supprime. Le champ de recherche trouve un texte dans tous les fichiers
(`node_modules` exclu) et ouvre la bonne ligne. Si le fichier a changé ailleurs pendant que vous l'éditiez
(mise à jour Git, l'app elle-même…), StackDroid demande avant d'écraser. Le dossier `.git` n'est jamais
affiché ni modifiable, et rien ne peut sortir du dossier de l'app (`..`, liens symboliques). Pour une app
issue d'un dépôt, préférez un commit pour les changements durables : une modification locale peut
bloquer la mise à jour Git si le même fichier change dans le dépôt.

## Terminal et logs

Les logs défilent **en direct** (flux Server-Sent Events). Onglet **Terminal** d'une app : lance une commande dans son dossier, comme dans un terminal sur
ordinateur (`npm run admin -- ajouter vous@exemple.fr`, `npm install paquet`, `npx …`, `node …`). Les
scripts du projet et les dernières commandes sont proposés en raccourcis ; si la commande pose une
question, répondez dans le champ du bas (**Fin** = Ctrl-D). Logs, terminal et journal du démon ont des
boutons **Copier** et **Partager** (messagerie, e-mail, Drive…).

## Git

- **Mettre à jour** : récupère les nouveaux commits (fast-forward), relance `npm install` si
  `package.json` ou le lockfile ont changé, exécute la commande de build, redémarre l'app.
- **Retour arrière automatique** : si l'installation ou le build échoue, si l'app s'arrête dans les
  15 s qui suivent son redémarrage ou si elle ne passe pas son contrôle de santé, StackDroid remet
  la version d'avant (fichiers, dépendances, build), la relance et vous prévient. Le commit fautif
  n'est pas réessayé automatiquement tant qu'un nouveau commit n'est pas publié.
  **Onglet Git → Revenir à la version précédente** fait la même chose à la main (et un second appui
  revient à la version récente).
- **Mise à jour instantanée** (onglet Git) : à chaque `git push`, le dépôt prévient StackDroid, qui
  met l'app à jour en quelques secondes. Pour un dépôt GitHub (compte connecté), le webhook est créé
  et tenu à jour tout seul ; pour GitLab, Gitea… l'adresse et le secret sont affichés, à coller dans
  les réglages du dépôt. Utilise le tunnel Internet ci-dessous (seule la réception des webhooks,
  signés, y est exposée).
- **Onglet Git** : branche, derniers commits, changement de branche, vérification des nouveautés.
- **Réglages → Vérif. Git (min)** : vérifie toutes les N minutes et met à jour tout seul.
- **Connecter Git** : token GitHub (lien de création fourni) ou token d'un autre serveur
  (GitLab, Gitea, Bitbucket…). Le token reste sur le téléphone ; il n'est jamais écrit dans les
  adresses des dépôts ni renvoyé par l'API.

Seules les adresses HTTPS sont prises en charge (Git est fait en JavaScript, sans SSH).

### Modifier et publier depuis le téléphone

L'onglet **Git** liste **Mes modifications** (A = ajouté, M = modifié, S = supprimé) : touchez un fichier
pour voir ses différences ligne à ligne, ↶ pour l'annuler (retour au dernier commit).

- **Enregistrer (commit)** les fichiers cochés avec un message, ou **Enregistrer et envoyer** (push) ;
- **Mettre de côté** des changements (stash) puis les **Reprendre** plus tard ;
- **Envoyer** les commits pas encore envoyés ; si le dépôt a aussi de nouveaux commits, **Fusionner avec le
  dépôt** d'abord (merge) ;
- **Mettre à jour** une app qui a des fichiers modifiés propose de **garder vos modifications** (mises de côté,
  mise à jour, puis reprises) ;
- app sans Git (modèle, archive, dossier…) : **Créer un dépôt Git** suit ses versions sur le téléphone, et
  **Publier le projet** crée le dépôt sur votre compte GitHub (privé par défaut) ou envoie vers une adresse
  GitLab, Gitea… L'app devient alors une app Git comme les autres (mises à jour, webhook).

L'auteur des commits se règle dans **Comptes Git → Identité des commits** (par défaut : votre compte
GitHub, avec son adresse « noreply »).

## Réseau : ouvrir les apps depuis les autres appareils

Icône **Wi-Fi** en haut, ou **Réglages → Réseau local** d'une app. Un partage ouvre un port sur le
Wi-Fi et le relaie vers l'app (même si elle n'écoute que sur `127.0.0.1`) ou vers un autre appareil
(`192.168.1.50:80`…). Chaque partage affiche son adresse (`http://192.168.1.23:13000`),
les connexions en cours et le volume échangé. Seuls les appareils du réseau local sont acceptés,
sauf si vous cochez l'option « hors réseau local ». Le trafic n'est pas chiffré : réservez cela
aux réseaux de confiance. **Piloter StackDroid depuis un autre appareil** expose aussi l'interface
(lien avec token à copier).

Un partage peut avoir un **mot de passe** : le navigateur le demande (nom d'utilisateur libre).
Conseillé dès que le réseau n'est pas le vôtre.

## Tâches planifiées

Onglet **Tâches** d'une app : une commande lancée à heures fixes dans son dossier, avec ses variables, secrets
et sa base (`node scripts/nettoyage.js`, `npm run rapport`…). Planning au choix (toutes les 15 min, chaque jour
à 3 h, au démarrage de StackDroid…) ou au format cron (`30 2 * * *`). **Lancer** l'exécute tout de suite ; la
sortie va dans les logs de l'app et la dernière est gardée avec la tâche. Une tâche en échec est notifiée. Pour
une app à base embarquée (SQLite, PGlite…), l'app peut être arrêtée pendant la tâche. Les tâches font partie des
sauvegardes.

## Alertes hors du téléphone

Menu **Alertes** : StackDroid prévient aussi sur **ntfy** (le plus simple : l'app ntfy et un sujet secret),
**Telegram** (votre bot), **Discord** (webhook d'un salon) ou un **webhook** HTTP à vous, quand une app plante,
ne répond plus, qu'une mise à jour est annulée, qu'une installation ou une tâche échoue. Niveau au choix (problèmes
seulement, chaque plantage, ou tout). **Envoyer un test** vérifie chaque canal. Les tokens ne sont jamais
réaffichés, et une même alerte n'est pas répétée plus d'une fois toutes les 5 minutes.

## Accès depuis Internet

Menu **Accès Internet**, ou **Réglages → Accès depuis Internet** d'une app : StackDroid ouvre un tunnel
Cloudflare « rapide » (gratuit, sans compte) et affiche une adresse `https://…trycloudflare.com`
qui mène à l'app depuis n'importe où, en 4G comme à l'autre bout du monde, sans ouvrir de port sur la
box. Un **mot de passe** est conseillé (demandé par le navigateur). L'adresse change quand StackDroid
redémarre. `cloudflared` (paquet Termux) est inclus dans l'APK.

**Adresse fixe avec votre domaine** (Réglages → Accès depuis Internet → Adresse fixe) : créez un tunnel
« Cloudflared » gratuit dans [Cloudflare Zero Trust](https://one.dash.cloudflare.com/) (domaine géré par
Cloudflare), collez la commande d'installation affichée (elle contient le token) et votre adresse
(`api.mondomaine.fr`). StackDroid indique alors le **service** à mettre dans « Public hostname » :
`http://localhost:<port>` (port fixe, choisi une fois). L'adresse ne change plus, même après un redémarrage.
Le token reste sur le téléphone (jamais affiché, ni dans la liste des processus).

## Sauvegardes

Menu **Sauvegardes** : un fichier `.dnbackup` contient les apps et leurs réglages, les fichiers des
apps sans Git (créées depuis un modèle), les bases PostgreSQL (`pg_dump`), les partages et, si vous
le cochez, les secrets et comptes Git. **Enregistrer** le copie où vous voulez (Téléchargements,
Drive…). **Restaurer** (sur ce téléphone ou un nouveau) ajoute ce qui manque : re-clone les dépôts,
recrée les bases, sans rien écraser. StackDroid fait aussi une sauvegarde automatique chaque jour
sur le téléphone (7 gardées).

## Journal du démon

Menu **⋯ → Journal du démon** : démarrages et plantages des apps, mises à jour Git, partages et
connexions refusées, actions effectuées, erreurs. Filtres Tout / Infos / Alertes / Erreurs et recherche.

## Ce qui fonctionne, ce qui ne fonctionne pas

| ✔ Fonctionne | ✖ Ne fonctionne pas |
|---|---|
| Serveurs Node.js : Express, Fastify, Hono, Koa, Socket.IO, bots Discord/Telegram… | Modules natifs à compiler sur place (node-gyp : `sqlite3`, `bcrypt`, `canvas`…) : utilisez les variantes en JS/WASM (`sql.js`, `bcryptjs`, PGlite…). Si l'installation échoue, StackDroid propose le remplaçant et, quand l'API est la même (`bcrypt` → `bcryptjs`, `node-sass` → `sass`), l'installe sous le même nom (alias npm) : le code ne change pas |
| `npm install`, `npm start`, `npm run build`, TypeScript via `tsx` | Paquets sans binaire pour Android (rare : esbuild, rolldown, lightningcss en ont un) |
| Outils avec binaire précompilé pour Android : esbuild, Vite, rolldown… | Ports < 1024 (interdits par Android sans root) |
| Node.js 24 LTS (`--env-file`, `node --run`…) | Accès Git en SSH |
| Conteneurs : images Docker publiées pour ARM (Nginx, Redis, MariaDB, EJBCA…), sans root | Images seulement amd64 (pas d'émulation), docker-compose, systemd dans un conteneur |

## Comment ça marche

```
APK
├── libnodeexe.so       Node.js 24 LTS pour Android (paquet Termux nodejs-lts)
├── lib*.so             ses bibliothèques (OpenSSL, ICU, libuv…), renommées par scripts/termux-node.py
├── libnodebin.so       petit lanceur « node » (android/app/src/main/cpp/nodebin.c)
├── libpgbundle.so      PostgreSQL (paquet Termux), extrait au 1er lancement
├── libcloudflared.so   cloudflared (paquet Termux) : tunnels pour l'accès depuis Internet
├── libprootbundle.so   proot + libtalloc (paquet Termux) : conteneurs, extrait au 1er lancement
├── libpybundle.so      Python + pip (paquets Termux) : apps Python, extrait au 1er lancement
├── libdnpty.so         pseudo-terminal du terminal interactif (src/native/dnpty.c)
└── assets/nodejs-project.zip
    ├── src/            démon StackDroid : API, supervision, Git (isomorphic-git), relais réseau,
    │                   santé, mesures /proc, tunnels, webhooks, sauvegardes
    ├── public/         interface web (affichée dans l'app)
    ├── templates/      modèles d'app
    └── node_modules/   isomorphic-git, npm
```

L'app cible Android 9 (targetSdk 28), comme Termux : c'est ce qui autorise l'exécution des binaires
installés par npm dans `node_modules` (esbuild, rolldown…). L'app crée des liens
`node`, `npm`, `npx` et `dnsh` vers `libnodebin.so`, qui choisit son rôle selon le nom utilisé.
`dnsh` (`src/android/sh.js`) permet d'utiliser les commandes de `node_modules/.bin` en les faisant
lancer par node. Un service au premier plan (notification) lance `node src/server.js` et le relance
s'il s'arrête ; l'interface est une WebView sur `http://127.0.0.1:8090`. Si ce port est déjà pris
par un autre programme (ancienne version Termux de StackDroid, autre build…), le démon prend le suivant
et l'écrit dans `ui.json` ; l'app vérifie que c'est bien son démon (il doit accepter son token) avant
d'afficher l'interface, et lui transmet le token directement : aucun token n'est jamais demandé.

Les données vivent dans le stockage privé de l'app : `files/droidnode/` (apps clonées, logs,
réglages, tokens).

## Compilation

L'APK est compilé par GitHub Actions (`.github/workflows/android.yml`) à chaque push et publié
dans la release **latest** pour la branche `main`. Pour compiler soi-même : Node 22, Python 3, dpkg-deb, JDK 17,
Android SDK + NDK 27, puis

```sh
npm ci --omit=dev
npm pack npm@10.9.9 && mkdir -p node_modules/npm && tar -xzf npm-10.9.9.tgz -C node_modules/npm --strip-components=1
python3 scripts/termux-node.py aarch64 android/app/termux/arm64-v8a
python3 scripts/termux-node.py arm     android/app/termux/armeabi-v7a
python3 scripts/termux-node.py x86_64  android/app/termux/x86_64
python3 scripts/termux-postgres.py aarch64 android/app/termux/arm64-v8a/libpgbundle.so      # idem arm, x86_64
python3 scripts/termux-cloudflared.py aarch64 android/app/termux/arm64-v8a/libcloudflared.so # idem arm, x86_64
cd android && ./gradlew assembleRelease
```

### Clé de signature (pour mettre à jour sans désinstaller)

Android n'accepte une mise à jour que si elle est signée avec la même clé. La clé n'est pas
stockée dans le dépôt : ajoutez-la une fois dans **Settings → Secrets and variables → Actions** :

- `ANDROID_KEYSTORE_BASE64` : le fichier keystore encodé en base64
  (`keytool -genkeypair -keystore droidnode.keystore -alias droidnode -keyalg RSA -validity 36500`
  puis `base64 -w0 droidnode.keystore`) ;
- `ANDROID_KEYSTORE_PASSWORD` : son mot de passe.

Sans ces secrets, la CI signe avec une clé temporaire : l'APK s'installe, mais il faut
désinstaller l'ancienne version (et donc perdre ses apps) avant chaque mise à jour.

## Développement sur ordinateur

Le démon fonctionne aussi sur Linux/macOS avec Node ≥ 18 :

```sh
npm install
node src/cli.js ui        # démarre le démon et affiche l'URL de l'interface
node src/cli.js help      # toutes les commandes (add, new, logs, update, rollback, tunnel, backup…)
npm test                  # bout en bout : apps, Git, réseau, santé, retour arrière, webhooks,
                          # tunnel (faux cloudflared), sauvegarde/restauration, PostgreSQL si installé
```

## API HTTP

`Authorization: Bearer <token>` (dans `<DROIDNODE_HOME>/config.json`)

| Méthode | Route | Action |
|---|---|---|
| GET/POST | `/api/apps` | liste / ajouter `{name, repo, branch, script, build, port, env, autostart, autoUpdate, install, start}` |
| GET/PATCH/DELETE | `/api/apps/:nom` | détail / réglages / supprimer (`?files=1`) |
| POST | `/api/apps/:nom/start\|stop\|restart\|install\|update\|check\|checkout` | actions (`checkout` : `{branch}`) |
| GET | `/api/apps/:nom/git`, `/api/apps/:nom/logs?lines=` | infos Git, logs |
| GET/PUT/PATCH/DELETE | `/api/apps/:nom/files?path=` | dossier ou fichier / écrire `{content, mtime, force, restart}` ou `{dir: true}` / renommer `{to}` / supprimer |
| GET | `/api/apps/:nom/files/search?q=` | recherche de texte dans les fichiers de l'app |
| GET | `/api/apps/:nom/db`, `/api/apps/:nom/db/rows?schema=&table=&offset=&limit=&sort=&desc=&q=` | tables de la base de l'app, lignes |
| POST/PATCH/DELETE | `/api/apps/:nom/db/rows` | ajouter `{table, values}` / modifier `{table, key, values}` / supprimer `{table, key}` |
| POST | `/api/apps/:nom/db/query` | console SQL `{sql, readOnly}` |
| GET/POST | `/api/apps/:nom/exec` | terminal : scripts et historique / lancer `{command}` → `{id}` |
| GET/POST | `/api/apps/:nom/exec/:id?from=`, `…/input`, `…/kill` | sortie (par morceaux), réponse `{data, eof}`, arrêt |
| POST | `/api/update-all`, `/api/shutdown` | |
| GET/POST | `/api/terminals` | terminaux ouverts / ouvrir `{app, cols, rows}` (app absente : téléphone) |
| GET | `/api/terminals/:id/stream` | écran en direct (Server-Sent Events : `init` avec l'écran actuel, `data`, `exit`) |
| POST/DELETE | `/api/terminals/:id/input`, `…/resize`, `/api/terminals/:id` | clavier `{data}`, taille `{cols, rows}`, fermer |
| GET | `/api/containers`, `/api/containers/inspect?image=` | conteneurs : état (proot, processeur, cache, images proposées) ; description d'une image avant création |
| POST | `/api/containers/prune`, `/api/apps/:nom/recreate` | effacer les couches inutilisées ; recréer un conteneur (volumes gardés) |
| GET/POST/DELETE | `/api/git/accounts[/:hôte]` | comptes Git (tokens masqués) |
| GET | `/api/git/repos` | dépôts GitHub du compte connecté |
| POST | `/api/git/probe` | `{url}` → branches, branche par défaut |
| GET/DELETE | `/api/daemon/logs?lines=&level=&q=` | journal du démon |
| GET | `/api/network` | IP du téléphone + partages |
| POST/PATCH/DELETE | `/api/network/shares[/:id]` | partages `{app}` ou `{host, targetPort}`, `port`, `lanOnly`, `enabled`, `password` (`''` : retirer) |
| POST | `/api/apps/:nom/rollback`, `/api/apps/:nom/health` | retour à la version précédente, test de santé immédiat |
| GET/POST/DELETE | `/api/apps/:nom/webhook` | mise à jour instantanée (webhook) |
| GET, PUT/DELETE | `/api/tunnels`, `/api/tunnels/:app` | accès Internet `{password}` |
| GET/POST | `/api/backups` | liste / créer `{secrets, databases}` |
| GET/DELETE | `/api/backups/:fichier`, `…/download` | aperçu, suppression, téléchargement |
| POST | `/api/backups/upload`, `/api/backups/:fichier/restore` | envoi d'un fichier (corps brut), restauration `{overwriteDatabases}` |
| GET | `/api/templates`, `/api/summary`, `/api/events?after=`, `/api/changelog` | modèles, résumé, événements, notes de version |
| GET | `/api/stream`, `/api/apps/:nom/logs/stream` | flux en direct (Server-Sent Events ; `?token=` accepté) |

`PATCH /api/apps/:nom` accepte aussi `secrets` (`{CLE: valeur}`, `null` pour supprimer ; les valeurs ne
sont jamais renvoyées), `healthPath` et `healthInterval`. `POST /api/apps` accepte `template`.
Conteneur : `POST /api/apps` avec `{name, image, port, env, cmd, entrypoint, user, volumes, start, autostart}` ;
`PATCH /api/apps/:nom` avec `{container: {ref, mainPort, cmd, entrypoint, user, volumes}}` ; `POST …/update`
met à jour l'image.
