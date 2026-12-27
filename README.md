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
- **Catalogue d'apps en un geste** (Uptime Kuma, n8n, Vaultwarden, Gitea, Home Assistant, **Google Antigravity**, bureaux Debian : Firefox, LibreOffice, GIMP…) et **stacks
  docker-compose** : plusieurs services ensemble, qui se joignent par leur nom
- **Sauvegardes en ligne chiffrées** (Nextcloud/WebDAV, S3, R2, B2…), **historique sur 30 jours** et
  **page d'état publique**, **pause automatique sur batterie faible**
- **Proxy inverse** (un port pour toutes les apps), **déploiement depuis l'ordinateur** (`stackdroid deploy`),
  **plusieurs téléphones** pilotés d'un seul écran
- **Diagnostic des plantages par IA** avec corrections en un geste, **débogage Node.js** (Chrome DevTools, VS Code)
- **Explorateur de base de données** PostgreSQL et SQLite (tables, modification des lignes, console SQL)
- **Éditeur de code** intégré : coloration syntaxique (Python, JS/TS, JSON, HTML/CSS, SQL, Rust, Go, PHP, Java,
  C/C++, Ruby, YAML, Markdown…), erreurs soulignées pendant la frappe, traces d'erreur des logs cliquables
- Logs en direct, terminal par app, journal du démon, interface claire/sombre

<p align="center">
  <img src="docs/screenshots/apps.png" width="190" alt="Liste des apps : état, ouvrir, démarrer ou arrêter">
  <img src="docs/screenshots/activite.png" width="190" alt="Activité d'une app : courbes processeur et mémoire, santé">
  <img src="docs/screenshots/modeles.png" width="190" alt="Nouvelle app depuis un modèle">
  <img src="docs/screenshots/internet.png" width="190" alt="Partage de chaque app sur le Wi-Fi ou Internet">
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
Pour une nouvelle version : StackDroid prévient (notification, et bandeau en haut de l'onglet **Apps**).
Touchez **Mettre à jour** : l'APK de l'appareil est téléchargé, contrôlé, puis Android demande de confirmer.
Vos apps et réglages sont conservés. Si la nouvelle version est signée avec une autre clé (voir « Clé de
signature » plus bas), StackDroid le dit avant de télécharger et ne propose pas de l'installer.

> Dans l'onglet **Réglages**, sur **Rester actif écran éteint**, touchez **Autoriser** : sinon Android peut
> suspendre les serveurs quand l'écran est éteint.

## Ajouter un serveur

Touchez **Ajouter → Mon code** : un seul formulaire pour tous les langages. Le langage est reconnu dans le code
récupéré (Node.js, Python, Rust, Go, PHP, Ruby, Java : voir plus bas) et les bonnes commandes sont choisies
toutes seules. Sources possibles :

- **Mes dépôts** — après avoir connecté GitHub (bouton **Connecter Git** en haut), choisissez
  un dépôt dans la liste, privés compris ;
- **URL Git** — collez `moi/projet`, `github.com/moi/projet` ou une adresse `https://…`.
  StackDroid vérifie l'accès et propose les branches avant de cloner ;
- **Modèle** — une app prête à modifier, sans dépôt : serveur Node.js, API Express, site statique,
  API + PostgreSQL, bot Telegram (sans dépendance), bot Discord, serveur Python, API Flask (chaque modèle
  indique son langage). Un bot demande son token dans
  **Réglages → Mots de passe et clés** avant de démarrer ;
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

### Dépôts imparfaits : ce que StackDroid rattrape tout seul

Un dépôt n'a pas besoin d'être préparé pour StackDroid. Il s'en sort aussi quand :

- **le projet est dans un sous-dossier** (`web/package.json`, `server/package.json`…) : s'il n'y a rien à la
  racine et un seul sous-dossier reconnaissable (ou un seul avec un script `start`), l'app y est installée,
  construite et lancée. Réglable dans **Réglages → Dossier du projet** ;
- **il n'y a pas de script `start`** : StackDroid prend `main` ou `server.js`/`index.js`/`app.js`, sinon
  `npm run preview`, `npm run serve`, `npm run dev`. Un site construit sans serveur (`npm run build` qui
  produit `dist/`, `build/` ou `out/`) ou un simple dossier HTML est servi par StackDroid, routes d'une
  application monopage comprises ;
- **Vite ignore `PORT`** (`vite`, `vite preview` et les outils construits dessus) : quand un port est réglé et
  que la commande ne fixe pas `--port`, Vite écoute quand même dessus ;
- **le serveur écoute sur `localhost`**, qui peut n'ouvrir que l'IPv6 `::1` : il écoute sur `127.0.0.1`, et
  reste joignable par les liens « Ouvrir », le partage Wi-Fi et les tunnels ;
- **il n'y a pas de `package-lock.json`**, ou `npm ci` échoue : `npm install` prend le relais ;
- **le build ne rend pas la main** après avoir réussi (« ✓ built in … » puis plus rien, à cause d'un plugin qui
  garde un timer ou un worker ouvert), ou laisse un processus en arrière-plan : quand plus rien ne bouge
  (ni sortie, ni travail du processeur) après un message de réussite, l'étape est considérée comme finie, ce
  qui traîne est arrêté et l'app démarre. Une commande totalement inactive pendant 10 minutes est arrêtée et
  signalée comme bloquée.

Pour que tout soit le plus rapide et le plus fiable, une app peut quand même suivre ces bonnes pratiques :
scripts `build` et `start` dans le `package.json`, un `start` qui sert le résultat sans tout reconstruire,
le port lu dans `process.env.PORT`, une ligne claire dans les logs au démarrage, peu de dépendances à
l'exécution et un `package-lock.json` versionné.

## Python (sans conteneur)

Touchez **Ajouter → Mon code**, comme pour Node.js : dépôt Git, archive, dossier du téléphone ou modèle (**Serveur Python**, sans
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
demande** (**Réglages → Outils avancés → Langages**, ou automatiquement à l'ajout d'un projet) : ce sont les paquets Android du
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
dans le Terminal. **C / C++** (clang, make, cmake) s'installe aussi depuis cet écran.

## Terminal

Onglet **Terminal** (ou **⋯ → Terminal** dans une app) : un vrai terminal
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

Touchez **Ajouter → Une image Docker** : indiquez une image — `keyfactor/ejbca-ce`,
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
- **Dossiers du téléphone** : onglet Conteneur (ou formulaire de création) → **Monter un dossier du
  téléphone** : choisissez un dossier (stockage interne, Téléchargements, Documents, carte SD…) et
  l'endroit où il apparaît dans le conteneur (`/mnt/documents` par défaut). Tout son contenu y est
  visible et modifiable, sans copie (`/sdcard/Documents:/mnt/documents` dans les volumes). Android demande
  une fois l'accès aux fichiers ;
- **Terminal** : les commandes tournent **dans** le conteneur (`apk add`, `apt-get install`, `psql`…) ;
- **Réglages** : variables d'environnement et secrets, commande, point d'entrée, utilisateur, port
  principal (celui qu'ouvrent le partage Wi-Fi et l'accès Internet).

### Conteneur depuis votre dépôt Git (Dockerfile)

＋ → Conteneur → onglet **Mon dépôt Git** : choisissez un de vos dépôts (GitHub connecté) ou collez son
adresse, public ou privé. StackDroid liste ses `Dockerfile` et fichiers compose :

- un **Dockerfile** est construit **sur le téléphone** : l'image de base (`FROM`) est téléchargée, puis
  chaque étape est exécutée dans le conteneur avec proot (`RUN apt-get…`, `npm ci`, `pip install`…).
  Pris en charge : `FROM … AS` (multi-étapes, `COPY --from=`), `RUN` (heredocs compris), `COPY`/`ADD`
  (`.dockerignore`, `--chmod`, archives `.tar.gz` décompressées, URL), `ARG` (arguments de build),
  `ENV`, `WORKDIR`, `USER`, `EXPOSE`, `VOLUME`, `CMD`, `ENTRYPOINT`, `SHELL`, `LABEL`. Ignorés :
  `RUN --mount`, `--chown`, `HEALTHCHECK`, `ONBUILD` ;
- un **docker-compose.yml / compose.yaml** crée une **stack** : les services avec `build:` sont
  construits depuis le dépôt, les autres téléchargent leur image ;
- **Mettre à jour depuis Git** (ou **Vérifier les nouveaux commits** toutes les N minutes) fait un
  `git pull` et reconstruit s'il y a un nouveau commit ; **Reconstruire** repart du même commit. Les
  volumes et dossiers montés sont gardés.

Pas de couches intermédiaires comme Docker : chaque construction repart de l'image de base (téléchargée
une seule fois). Le code cloné est dans `apps/<nom>/src`.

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
- un conteneur = un service (pas de systemd) : pour plusieurs services ensemble, utilisez une **stack**
  (fichier docker-compose, ci-dessous) ;
- plus lent qu'un vrai Docker pour écrire beaucoup de fichiers (installation de paquets), vitesse normale
  ensuite ; pas de limite de mémoire ou de processeur par conteneur ;
- aucune isolation de sécurité : n'installez que des images de confiance.

## Catalogue d'apps

**Ajouter → Une app toute prête** : Uptime Kuma, n8n, Vaultwarden, Gitea, Home
Assistant, File Browser, Adminer, Redis, MariaDB, Mosquitto, Nginx, WordPress (avec sa base). Chaque
entrée est déjà réglée pour le téléphone : image publiée pour ARM, port ≥ 1024 (Vaultwarden sur 8000,
File Browser sur 8081…), dossiers de données gardés, mots de passe générés et rangés dans les
**Secrets**. En ligne de commande : `stackdroid catalog`, puis `stackdroid install uptime-kuma`.

**Bureaux graphiques Debian** (catégorie Bureau) : **Bureau Debian** (un ordinateur Debian complet,
bureau XFCE, terminal, Firefox), **Firefox**, **LibreOffice**, **GIMP**, **Inkscape**, **Audacity**.
Tous partagent le même bureau (`templates/catalog/desktop` : TigerVNC, Openbox ou XFCE, noVNC, son et
micro par PulseAudio) que Google Antigravity, et s'ouvrent pareil (bouton **Bureau**, ou **Navigateur**).
Personnalisation : à l'installation (ou ensuite dans les Réglages de l'app), `PACKAGES` ajoute des
paquets Debian (installés au démarrage, réinstallés après **Recréer**) et `DESKTOP_APP` choisit le
programme affiché en plein écran (vide : bureau complet). Ex. Bureau Debian avec `PACKAGES=vlc` et
`DESKTOP_APP=vlc` : VLC seul, en plein écran. Plusieurs bureaux peuvent tourner ensemble : chacun reçoit
son écran X, son port web (6080, 6081…) et ses ports de son.

**Google Antigravity** (catégorie Développement) : la vraie application graphique de Google (agents de
code IA), affichée **dans StackDroid** (bouton **Bureau**) ou dans le navigateur. Google ne publie pas d'image Docker : StackDroid
construit le conteneur sur le téléphone (Debian) et y télécharge l'archive officielle pour Linux arm64
(`storage.googleapis.com/antigravity-public`, dernière version donnée par le service de mise à jour de
Google). Un bureau virtuel (TigerVNC + Openbox) l'affiche :

- **Bureau** (fiche de l'app, ou l'icône à droite dans la liste) : visualiseur VNC intégré à l'app, sans
  navigateur. Le bureau prend la taille de l'écran en pixels réels (net sur tablette) et la suit à la
  rotation. Doigt : toucher = clic, appui long = clic droit, glisser = glisser-déposer, deux doigts = molette.
  **Clavier et souris Bluetooth** : toutes les touches (Échap, Tab, flèches, F1…F12, Ctrl, Alt, AltGr,
  accents AZERTY), trois boutons, molette et forme du curseur. La barre du haut ouvre le clavier de
  l'écran, envoie Échap / Tab / Ctrl / Alt, colle le presse-papiers du téléphone et règle la **Taille** de l'interface.
- **Navigateur** (noVNC, secours) : adresse de l'app (port **6080**), mot de passe : variable `VNC_PASSWORD` dans l'onglet Réglages de l'app
  (Variables d'environnement, 8 caractères générés, modifiable). La page aussi donne au bureau la taille de l'écran en pixels réels.

Puis **Continue with Google** : la connexion s'ouvre dans Firefox (dans le même bureau), et le lien
apparaît aussi dans les **logs** de l'app, à toucher pour se connecter avec le navigateur du téléphone. Projets dans
`/workspace`, connexion et réglages dans `/root` (volumes gardés). **Recréer** installe la dernière
version. La variable `SCALE` (par défaut `2`) règle la taille du texte : `2` pour un téléphone ou une
tablette, `1` pour un écran d'ordinateur ; `RESOLUTION` n'est plus que la taille au démarrage. Téléphones 64 bits
seulement, environ 1,2 Go une fois installé.

## Stacks (docker-compose)

**Ajouter → J'ai un fichier docker-compose.yml** : collez un fichier `docker-compose.yml` (ou son adresse, un lien GitHub
« blob » suffit, ou choisissez le fichier). StackDroid montre les services dans leur ordre de démarrage,
demande les variables `${VAR}` à renseigner (mots de passe laissés vides : générés), puis crée un
conteneur par service et les démarre dans l'ordre de `depends_on` (chacun attend que ceux dont il
dépend aient ouvert leur port).

- Chaque service joint les autres **par son nom** (`db`, `redis`…) : les noms sont ajoutés au
  `/etc/hosts` de tous les conteneurs de la stack et pointent sur `127.0.0.1` (réseau partagé).
- Pris en charge : `image`, `ports`, `environment` (liste ou objet), `volumes` (nommés — partagés entre
  services s'ils sont utilisés par plusieurs —, `./dossier`, `/chemin`), `command`, `entrypoint`, `user`,
  `working_dir`, `depends_on`, `restart`, `hostname`, `container_name`, `extra_hosts`, `${VAR:-défaut}`.
- `build:` : construit sur le téléphone quand la stack est créée depuis son dépôt Git (onglet **Mon dépôt
  Git** du formulaire Conteneur) ; sinon l'image indiquée par `image:` est téléchargée.
- Ignoré, avec un avertissement : `networks`, `healthcheck`, `deploy`,
  `cap_add`… Un port publié différent (`8085:80`) n'existe pas sur le téléphone : le service écoute
  directement sur son port (80 → 2080).
- Chaque service reste une app à part entière (logs, terminal, santé, Wi-Fi, Internet). La stack se
  démarre, s'arrête et se supprime d'un geste.
- **Modifier le docker-compose.yml** (fiche de la stack, ou **Plus → Stack** d'un de ses services) : l'aperçu
  montre les services ajoutés, modifiés ou retirés ; eux seuls sont touchés, les images sont vérifiées avant,
  et les données (volumes) sont toujours gardées.
- **Mettre à jour** relit le fichier (git pull si la stack vient d'un dépôt), retélécharge les images publiées
  à nouveau et reconstruit les services `build:`. Une étiquette fixe (`mariadb:11.4.2`) ne bouge jamais :
  changez-la dans le fichier. **Tout reconstruire** recrée tous les conteneurs.
- Supprimée sans ses données, une stack recréée sous le même nom propose de les reprendre. En ligne de commande :
  `stackdroid stack up monsite --file docker-compose.yml --var DB_PASSWORD=…`, `stackdroid stack ls`.

## Activité, santé et notifications

Onglet **Activité** d'une app : processeur (100 % = un cœur) et mémoire de l'app et de ses
sous-processus, avec les 5 dernières minutes en courbe (touchez la courbe pour lire une valeur),
état du contrôle de santé, dernière mise à jour et événements récents.

**Historique** (même onglet) : disponibilité sur 24 h, 7 jours et 30 jours (temps en marche et en bonne
santé, pendant que StackDroid tournait), barres de disponibilité, processeur et mémoire sur la période.
Une mesure par minute gardée 24 h, une moyenne par heure gardée 30 jours.

**Page d'état publique** (**Partage → Outils avancés → Page d'état publique**) : une page sans token, à donner à vos
utilisateurs, qui montre si chaque service choisi est en ligne avec 30 jours de disponibilité (aucun
port, aucun log, aucune adresse). Partagez-la sur le Wi-Fi ou publiez-la sur Internet d'un geste.
Version JSON : `/status.json`.

**Batterie** (Réglages de l'app → Batterie) : mise en pause sous un seuil (10 à 50 %) ou quand le
téléphone est débranché, reprise toute seule au seuil + 5 % ou au branchement. Démarrer l'app à la main
pendant une pause est respecté. Vue d'ensemble : **Réglages → Batterie**.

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
et dans son Terminal (`psql` y fonctionne). **Réglages → Outils avancés → Bases de données** : état, bases et tailles, adresse à
copier ; **Réglages** d'une app : activer/désactiver sa base. PostgreSQL écoute sur 127.0.0.1:5432
(superutilisateur à mot de passe aléatoire), démarre avec la première app qui en a besoin et est relancé
s'il s'arrête. Supprimer une app « avec ses fichiers » supprime aussi sa base.

### Explorer et modifier la base

Onglet **Base** d'une app (ou bouton **Explorer** de l'écran **Bases de données**) :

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

### Bases SQLite

L'onglet **Base** apparaît aussi pour les apps qui ont des bases SQLite (fichiers `.db`, `.sqlite`,
`.sqlite3` dans leur dossier, ou dans les volumes d'un conteneur, comme Uptime Kuma) : mêmes tables,
filtres, modification des lignes et console SQL (lecture seule par défaut). Une table sans clé primaire
se modifie par son `rowid`. Le moteur SQLite de Node.js est utilisé : rien à installer, et l'app peut
continuer de tourner pendant ce temps.

## Secrets et fichier .env

**Réglages → Mots de passe et clés** : mots de passe, tokens, clés d'API. Donnés à l'app comme variables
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

## Diagnostic par IA

Dans les **Logs** d'une app, **Diagnostiquer** (mis en avant quand l'app plante) : l'assistant lit les
derniers logs, les réglages, le fichier de dépendances et les extraits de code cités dans les traces
d'erreur, puis explique la cause en français, donne les étapes à suivre et propose des corrections
(fichier, texte remplacé) à **appliquer d'un geste**, avec redémarrage. Il connaît les particularités du
téléphone (ports < 1024, modules natifs, conteneurs arm64…).

Au choix : **Claude** (Anthropic), **Mistral AI** ou **Gemini** (Google), avec **votre** clé API (menu
**Entretien → Assistant IA** ; clé créée sur console.anthropic.com, console.mistral.ai ou
aistudio.google.com, facturée à l'usage). Le fournisseur est reconnu à la forme de la clé, et le modèle
se change dans les réglages. Avec plusieurs clés, le **relais automatique** passe au fournisseur suivant
si le premier est en panne, à court de quota ou refuse. Les clés restent sur le téléphone. Rien n'est
envoyé avant que vous touchiez « Analyser » ; les secrets de l'app sont retirés des logs envoyés.

## Ports occupés et anciennes instances

Les apps et les conteneurs partagent les ports du téléphone. Au démarrage, StackDroid :

- **arrête une ancienne instance de l'app restée en vie** (StackDroid fermé brutalement, Java resté en
  arrière-plan…), qui garderait ses ports ;
- **prévient si un port voulu est déjà pris**, en nommant le coupable : une autre app StackDroid, un
  processus (avec son numéro, pour `kill`), ou une autre app Android ;
- **lit les logs** : une erreur « Address already in use » / `EADDRINUSE` (Java, Node, Python, nginx, Go…),
  même sur un port interne au conteneur comme le 8090 d'EJBCA, est expliquée de la même façon, avec
  une notification. L'assistant IA reçoit aussi cette information.

## Débogage Node.js

Réglages de l'app → **Débogage** : l'inspecteur Node.js s'ouvre dans le processus de l'app (pas dans
`npm`) au prochain démarrage, sur le port 9229 par défaut. Partagez-le sur le Wi-Fi d'un geste, puis
sur l'ordinateur : `chrome://inspect` → **Configure…** → `IP-du-téléphone:port`, ou une configuration
« Attach » dans VS Code. Points d'arrêt, console, profilage mémoire et processeur. L'inspecteur n'a pas
de mot de passe : réseau de confiance seulement, et désactivez-le après.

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

Onglet **Partage → Wi-Fi**, ou **Réglages → Wi-Fi** d'une app. Un partage ouvre un port sur le
Wi-Fi et le relaie vers l'app (même si elle n'écoute que sur `127.0.0.1`) ou vers un autre appareil
(`192.168.1.50:80`…). Chaque partage affiche son adresse (`http://192.168.1.23:13000`),
les connexions en cours et le volume échangé. Seuls les appareils du réseau local sont acceptés,
sauf si vous cochez l'option « hors réseau local ». Le trafic n'est pas chiffré : réservez cela
aux réseaux de confiance. **Piloter StackDroid depuis un autre appareil** expose aussi l'interface
(lien avec token à copier).

Un partage peut avoir un **mot de passe** : le navigateur le demande (nom d'utilisateur libre).
Conseillé dès que le réseau n'est pas le vôtre.

### Proxy : un seul port pour toutes les apps

**Partage → Outils avancés → Proxy** : un port (8088 par défaut) sert toutes les apps, chacune à son adresse —
par chemin (`http://téléphone:8088/blog/` → app « blog », préfixe retiré ou gardé) ou par nom d'hôte
(`api.maison.lan`). WebSocket compris, en-têtes `X-Forwarded-*` transmis, redirections corrigées.
Réseau local seulement par défaut, mot de passe au choix, et **un seul tunnel Internet** (adresse https)
pour publier toutes les apps du proxy. Une règle disparaît avec son app.

### Plusieurs téléphones

**Partage → Mes appareils → Relier un autre appareil** : collez le « lien avec token » d'un autre téléphone StackDroid
(Réseau et partages → Piloter StackDroid depuis un autre appareil). Vous voyez ses apps, leur état,
processeur et mémoire, et vous les démarrez ou arrêtez d'ici ; **Ouvrir** affiche son interface complète.
C'est le démon qui interroge l'autre appareil.

**QR code** (même écran) : affichez-le sur un appareil, scannez-le avec l'autre. Il contient l'adresse
chiffrée de l'appareil et un code à usage unique valable 5 minutes, pas le token ; les deux appareils
s'échangent ensuite leurs accès par le tunnel, dans les deux sens. L'appareil photo ne sert qu'à cela.
La liaison est rétablie au démarrage de StackDroid et testée toutes les 30 secondes sans échange. Un
appareil où StackDroid est arrêté ne peut pas être réveillé à distance : gardez **Démarrer avec le
téléphone** activé et autorisez l'activité écran éteint.

**Lien de cet appareil** (même écran) donne un lien `stackdroid:…` à coller sur l'autre : la liaison est
directe et chiffrée de bout en bout, en Wi-Fi comme par Internet, sans compte ni réglage de la box. Elle
utilise [iroh](https://www.iroh.computer) (programme `dumbpipe`, MIT / Apache 2.0, livré dans l'APK). Chaque
appareil est retrouvé par sa clé publique, même si son adresse change. Quand aucune connexion directe
n'est possible, les relais publics de number 0 transportent les données chiffrées : ils ne peuvent pas les
lire, mais voient les adresses Internet et le volume. Le lien contient le token : il donne accès à tout
StackDroid.

### Synchroniser une app entre deux appareils

**Partage**, bouton **Synchro** à côté de l'app (ou **Tout synchroniser**). L'app y est installée si besoin,
et ses données suivent en continu, par morceaux de 1 Mo (seuls ceux qui changent).

- **Wi-Fi seulement, ou Wi-Fi et mobile**, au choix sur chaque appareil. Hors Wi-Fi, la synchronisation est
  alors en pause ; démarrer une app ouverte ailleurs propose d'utiliser le réseau mobile cette fois, ou la
  dernière copie.
- **Un seul appareil ouvert à la fois.** Démarrer l'app d'un côté l'arrête de l'autre et transmet les
  dernières données. Les tâches planifiées ne tournent que là où elle est ouverte.
- **Ce qui est synchronisé** : le dossier de l'app (hors `node_modules`, logs, dossiers de build), ses
  bases SQLite, sa base PostgreSQL, les volumes d'un conteneur ou d'une stack entière. Pour une app venue
  de Git, le code suit le dépôt : seuls les fichiers non suivis, les bases et `data/` sont transmis.
- **Pas synchronisés** : les dossiers du téléphone montés dans un conteneur, et les réglages changés après
  l'activation.
- **Changements des deux côtés sans contact** : les fichiers différents sont réunis ; pour un même fichier
  ou une base, StackDroid demande lesquels garder (ou garde les plus récents, au choix). Les trois
  dernières versions écartées restent récupérables.

## Déployer depuis l'ordinateur

```sh
npx stackdroid deploy ./mon-projet --to "http://192.168.1.20:8091/#token=…" --name mon-site
```

Le lien est celui de **Réseau et partages → Piloter StackDroid depuis un autre appareil**. Le dossier
est envoyé en archive (sans `node_modules`, `.git`, `.venv`… ni ce que liste `.stackdroidignore`) :
la première fois l'app est créée et démarrée, ensuite elle est mise à jour (dépendances, build,
redémarrage), avec retour automatique à la version d'avant si elle ne démarre plus. Options :
`--script`, `--port`, `--no-start`. Variables `STACKDROID_URL` et `STACKDROID_TOKEN` acceptées, par
exemple dans une action GitHub (avec un tunnel nommé ou Tailscale pour joindre le téléphone) :

```yaml
- run: npx stackdroid deploy . --name mon-site
  env:
    STACKDROID_URL: https://stackdroid.mondomaine.fr
    STACKDROID_TOKEN: ${{ secrets.STACKDROID_TOKEN }}
```

## Tâches planifiées

Onglet **Tâches** d'une app : une commande lancée à heures fixes dans son dossier, avec ses variables, secrets
et sa base (`node scripts/nettoyage.js`, `npm run rapport`…). Planning au choix (toutes les 15 min, chaque jour
à 3 h, au démarrage de StackDroid…) ou au format cron (`30 2 * * *`). **Lancer** l'exécute tout de suite ; la
sortie va dans les logs de l'app et la dernière est gardée avec la tâche. Une tâche en échec est notifiée. Pour
une app à base embarquée (SQLite, PGlite…), l'app peut être arrêtée pendant la tâche. Les tâches font partie des
sauvegardes.

## Alertes hors du téléphone

**Réglages → Alertes** : StackDroid prévient aussi sur **ntfy** (le plus simple : l'app ntfy et un sujet secret),
**Telegram** (votre bot), **Discord** (webhook d'un salon) ou un **webhook** HTTP à vous, quand une app plante,
ne répond plus, qu'une mise à jour est annulée, qu'une installation ou une tâche échoue. Niveau au choix (problèmes
seulement, chaque plantage, ou tout). **Envoyer un test** vérifie chaque canal. Les tokens ne sont jamais
réaffichés, et une même alerte n'est pas répétée plus d'une fois toutes les 5 minutes.

## Accès depuis Internet

Onglet **Partage → Internet**, ou **Réglages → Internet** d'une app : StackDroid ouvre un tunnel
Cloudflare « rapide » (gratuit, sans compte) et affiche une adresse `https://…trycloudflare.com`
qui mène à l'app depuis n'importe où, en 4G comme à l'autre bout du monde, sans ouvrir de port sur la
box. Un **mot de passe** est conseillé (demandé par le navigateur). L'adresse change quand StackDroid
redémarre. `cloudflared` (paquet Termux) est inclus dans l'APK.

**Adresse fixe avec votre domaine** (Partage → Accès Internet → Adresse fixe) : créez un tunnel
« Cloudflared » gratuit dans [Cloudflare Zero Trust](https://one.dash.cloudflare.com/) (domaine géré par
Cloudflare), collez la commande d'installation affichée (elle contient le token) et votre adresse
(`api.mondomaine.fr`). StackDroid indique alors le **service** à mettre dans « Public hostname » :
`http://localhost:<port>` (port fixe, choisi une fois). L'adresse ne change plus, même après un redémarrage.
Le token reste sur le téléphone (jamais affiché, ni dans la liste des processus).

## Sauvegardes

**Réglages → Sauvegardes → Tout sauvegarder** crée un fichier `complete-….dnbackup` (un `tar.gz`) avec
**tout** : dossiers des apps tels quels (dépôt Git, fichiers non suivis, `node_modules`), système et volumes
des conteneurs, stacks, bases PostgreSQL (`pg_dump`), langages installés, dossier du Terminal, réglages,
comptes et secrets. Chaque app (ou stack) est arrêtée le temps de sa copie puis relancée, et le fichier est
relu en entier avant d'être déclaré bon. **Enregistrez-le ailleurs que sur l'appareil** : il contient vos
mots de passe, et une désinstallation efface celui resté dans StackDroid. Il se recrée sur un appareil au même
type de processeur. Non copiés : les dossiers du téléphone montés dans un conteneur (listés à la fin) et le
cache des images déjà installées.

**Restaurer** propose deux choix : **Tout restaurer** (StackDroid redevient celui de la sauvegarde ; l'état
d'avant est gardé jusqu'à ce que vous l'effaciez) ou **Ajouter ce qui manque** (apps absentes seulement).
Tout est extrait et contrôlé avant le moindre changement : il faut donc la place libre correspondante.

**Chaque semaine** (interrupteur en haut du même écran, coupé au départ), la sauvegarde complète se fait
toute seule : entre 1 h et 6 h, quand l'appareil est en charge. Les deux dernières sont gardées. Si un
stockage est relié (ci-dessous), elle y est aussi envoyée, en Wi-Fi seulement ou aussi en réseau mobile, dès
que le réseau le permet ; les deux dernières y sont gardées. Un échec ou un retard est signalé une fois.

StackDroid fait aussi chaque jour une **sauvegarde légère** (7 gardées) : réglages, bases, fichiers des apps
sans Git et volumes de moins de 25 Mo, partages et comptes. La restaurer re-clone les dépôts et
retélécharge les images, sans rien écraser.

### Sauvegardes en ligne

Sauvegardes → **Copie sur mon NAS ou en ligne** : WebDAV (TrueNAS avec son app WebDAV, Nextcloud, ownCloud, Koofr, pCloud, NAS Synology/QNAP…) ou S3
(Amazon S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO…). Y sont envoyées chaque
sauvegarde légère manuelle, la quotidienne et la complète si vous le cochez (5 Go au plus en S3) ; les automatiques sont limitées au nombre choisi (14 par
défaut). Avec une **phrase secrète**, le fichier est chiffré (AES-256-GCM) avant l'envoi : le stockage ne
voit rien, mais sans la phrase la restauration est impossible. **En ligne…** liste les sauvegardes du
stockage pour en restaurer une sur ce téléphone ou un nouveau.

## Journal du démon

**Réglages → Outils avancés → Journal du démon** : démarrages et plantages des apps, mises à jour Git, partages et
connexions refusées, actions effectuées, erreurs. Filtres Tout / Infos / Alertes / Erreurs et recherche.

## Ce qui fonctionne, ce qui ne fonctionne pas

| ✔ Fonctionne | ✖ Ne fonctionne pas |
|---|---|
| Serveurs Node.js : Express, Fastify, Hono, Koa, Socket.IO, bots Discord/Telegram… | Modules natifs à compiler sur place (node-gyp : `sqlite3`, `bcrypt`, `canvas`…) : utilisez les variantes en JS/WASM (`sql.js`, `bcryptjs`, PGlite…). Si l'installation échoue, StackDroid propose le remplaçant et, quand l'API est la même (`bcrypt` → `bcryptjs`, `node-sass` → `sass`), l'installe sous le même nom (alias npm) : le code ne change pas |
| `npm install`, `npm start`, `npm run build`, TypeScript via `tsx` | Paquets sans binaire pour Android (rare : esbuild, rolldown, lightningcss en ont un) |
| Outils avec binaire précompilé pour Android : esbuild, Vite, rolldown… | Ports < 1024 (interdits par Android sans root) |
| Node.js 24 LTS (`--env-file`, `node --run`…) | |
| Conteneurs : images Docker publiées pour ARM (Nginx, Redis, MariaDB, EJBCA…), sans root | Images seulement amd64 (pas d'émulation), systemd dans un conteneur |
| Stacks docker-compose (services à partir d'images) | `build:` dans un docker-compose (publiez l'image), réseaux Docker séparés |
| Adresses Git `git@…` et `ssh://` (converties en https, avec le token du compte) | Serveur Git accessible seulement en SSH (clé SSH) |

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

`Authorization: Bearer <token>` (dans `<DROIDNODE_HOME>/config.json`). Le token n'est jamais accepté dans
l'adresse. Après 10 tokens refusés en 10 minutes, le client est bloqué 10 minutes (429).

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
| GET/POST | `/api/backups` | liste, travail en cours (`job`) / créer `{full, cloud}` (complète) ou `{secrets, databases}` (légère) |
| PUT, POST | `/api/backups/auto` | sauvegarde complète de la semaine `{on, send, network: wifi\|any}` ; POST : envoyer tout de suite |
| DELETE | `/api/backups/job` | annuler la sauvegarde ou la restauration complète en cours |
| GET/POST/DELETE | `/api/backups/previous` | état d'avant la dernière restauration : taille, y revenir, effacer (`?files=1`) |
| GET/DELETE | `/api/backups/:fichier`, `…/download` | aperçu, suppression, téléchargement |
| POST | `/api/backups/upload`, `/api/backups/:fichier/restore` | envoi d'un fichier (corps brut), restauration `{overwriteDatabases}` ; complète : `{mode: replace\|missing, clone}` |
| GET | `/api/templates`, `/api/summary`, `/api/events?after=`, `/api/changelog` | modèles, résumé, événements, notes de version |
| GET | `/api/stream-key` | clé des flux en direct : `{ key }` (dérivée du token, n'ouvre que les flux) |
| GET | `/api/stream`, `/api/apps/:nom/logs/stream`, `/api/terminals/:id/stream` | flux en direct (Server-Sent Events) : en-tête Bearer, ou `?key=<clé des flux>` pour `EventSource` |
| GET, POST | `/api/catalog`, `/api/catalog/:id/install` | catalogue d'apps / installer `{name, env}` (bureaux : `env.PACKAGES`, `env.DESKTOP_APP`) |
| GET/POST, POST | `/api/stacks`, `/api/stacks/parse` | stacks / créer `{name, compose \| url, variables, start}` / aperçu sans rien créer |
| GET/DELETE, POST | `/api/stacks/:nom` (`?files=1`), `/api/stacks/:nom/start\|stop\|restart\|update` | détail, suppression, actions |
| GET/PUT/DELETE, POST | `/api/cloud`, `/api/cloud/test` | stockage en ligne `{type: webdav\|s3, url, user, password, endpoint, bucket, region, accessKey, secretKey, passphrase, auto, keep}`, test |
| GET, POST, DELETE | `/api/cloud/files`, `/api/cloud/files/:f/import`, `/api/cloud/files/:f` ; POST `/api/backups/:f/cloud` | sauvegardes en ligne : liste, rapatrier, supprimer ; envoyer une sauvegarde locale |
| GET | `/api/power`, `/api/apps/:nom/history?range=24h\|7d\|30d` | batterie et apps en pause ; historique et disponibilité |
| GET/PUT, PUT/DELETE | `/api/status-page`, `/api/status-page/tunnel` | page d'état `{enabled, port, title, apps, labels}` ; publication sur Internet |
| GET/PUT, PUT/DELETE | `/api/proxy`, `/api/proxy/tunnel` | proxy `{enabled, port, lanOnly, password, routes: [{match: path\|host, value, app, port, strip}]}` |
| GET, GET/POST/PATCH/DELETE, POST | `/api/apps/:nom/sqlite?file=`, `…/sqlite/rows`, `…/sqlite/query` | bases SQLite (mêmes réponses que `/db`) |
| GET/PUT ; GET, POST | `/api/ai` ; `/api/apps/:nom/ai/context`, `…/ai/diagnose`, `…/ai/apply` | clé API ; contexte envoyé, diagnostic, appliquer `{file, search, replace, restart}` |
| GET/POST, PATCH/DELETE | `/api/devices`, `/api/devices/:id` | autres appareils `{link, name}` |
| GET/POST/DELETE | `/api/link` | lien direct chiffré de cet appareil |
| POST/GET | `/api/link/pair` | nouveau QR code, état de l'appairage |
| POST | `/api/pair` | code du QR code échangé contre l'accès (sans token, usage unique) |
| GET/POST | `/api/sync` | synchronisations `{key: "app:nom", link \| device, from: "me"\|"peer", onConflict}` |
| PUT | `/api/sync` | `{network: "any"\|"wifi"}` |
| POST | `/api/sync/pull` | `{key, device}` : app qui n'est que sur l'autre appareil |
| PATCH/DELETE, POST | `/api/sync/:key`, `…/resolve`, `…/restore` | réglage, arrêt, données à garder, reprise d'une copie |
| POST, GET | `/api/devices/:id/apps/:app/start\|stop\|restart\|update`, `/api/devices/:id/apps/:app/logs`, `/api/devices/:id/open` | actions à distance, logs, lien d'ouverture |
| POST | `/api/deploy?name=&start=&script=&port=` | corps : archive .tar.gz ; crée l'app ou la met à jour (`stackdroid deploy`) |

`PATCH /api/apps/:nom` accepte aussi `power` (`{minBattery, chargingOnly}`), `inspect` (`{port}` ou `false`), `secrets` (`{CLE: valeur}`, `null` pour supprimer ; les valeurs ne
sont jamais renvoyées), `healthPath` et `healthInterval`. `POST /api/apps` accepte `template`.
Conteneur : `POST /api/apps` avec `{name, image, port, env, cmd, entrypoint, user, volumes, start, autostart}` ;
`PATCH /api/apps/:nom` avec `{container: {ref, mainPort, cmd, entrypoint, user, volumes}}` ; `POST …/update`
met à jour l'image.
