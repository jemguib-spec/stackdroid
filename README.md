# DroidNode

Une app Android qui installe, fait tourner **en arrière-plan** et **met à jour via Git**
vos serveurs Node.js — directement sur le téléphone, **sans Termux ni rien d'autre à installer**.

- Un seul APK : Node.js 24 LTS (compilé pour Android par le projet [Termux](https://termux.dev), dont seuls
  les fichiers sont réutilisés : Termux n'est pas nécessaire), npm et Git (en JavaScript,
  [isomorphic-git](https://isomorphic-git.org)) sont embarqués dedans
- Service permanent avec notification : les serveurs continuent quand l'app est fermée
- Redémarrage automatique en cas de plantage, démarrage avec le téléphone
- Git : clone, mise à jour (pull + npm install + build + redémarrage), branches, mise à jour automatique
- Partage sur le Wi-Fi pour ouvrir vos apps depuis un PC ou une tablette
- Journal du démon, logs par app, interface claire/sombre

## Installation

1. Sur le téléphone, ouvrez **<https://github.com/jemguib-spec/npm/releases/latest>**.
2. Téléchargez **`droidnode-arm64-v8a.apk`** (la plupart des téléphones ;
   `armeabi-v7a` pour les anciens téléphones 32 bits).
3. Ouvrez le fichier et autorisez l'installation (« sources inconnues »).
4. Lancez **DroidNode** et acceptez les notifications.

> Si vous aviez installé une version précédente (via Termux, ou l'APK de la release
> `android-latest`), désinstallez-la ou arrêtez-la : elle n'est plus nécessaire.

La première ouverture prend quelques secondes (extraction du moteur Node.js).
Pour une nouvelle version : menu **⋯ → Nouvelle version de DroidNode**, installez l'APK
par-dessus (vos apps et réglages sont conservés si la clé de signature est configurée, voir
« Clé de signature » plus bas).

> Dans le menu **⋯**, touchez **Économie de batterie → Autoriser** : sinon Android peut
> suspendre les serveurs quand l'écran est éteint.

## Ajouter un serveur

Touchez **＋** :

- **Mes dépôts** — après avoir connecté GitHub (bouton **Connecter Git** en haut), choisissez
  un dépôt dans la liste, privés compris ;
- **URL Git** — collez `moi/projet`, `github.com/moi/projet` ou une adresse `https://…`.
  DroidNode vérifie l'accès et propose les branches avant de cloner.

Rien d'autre à régler : **Installer** clone, lance `npm install`, puis `npm run build` si le projet en a
un, et démarre l'app, comme sur un ordinateur. Les ports ouverts par l'app sont détectés et affichés
(liens cliquables) ; un port interdit sur Android (< 1024) est déplacé automatiquement : 80 → 8080,
443 → 8443. Un dossier créé sans son parent dans le dossier de l'app (ex. `data/pglite` sur un clone
neuf, `data/` n'étant pas dans Git) est créé avec lui. Le champ **Port** reste disponible pour imposer
`PORT`. Touchez une app pour ses **Logs**, son onglet **Git** et ses **Réglages**.

## Base de données PostgreSQL

DroidNode embarque un vrai PostgreSQL (paquet Termux, comme Node.js). Une app qui utilise un pilote
PostgreSQL (`pg`, `postgres`, Prisma…) et n'a pas sa propre `DATABASE_URL` reçoit automatiquement sa
base et un rôle non superutilisateur : `DATABASE_URL`, `DATABASE_SSL=0` et `PG*` dans son environnement
et dans son Terminal (`psql` y fonctionne). Menu **Bases de données** : état, bases et tailles, adresse à
copier ; **Réglages** d'une app : activer/désactiver sa base. PostgreSQL écoute sur 127.0.0.1:5432
(superutilisateur à mot de passe aléatoire), démarre avec la première app qui en a besoin et est relancé
s'il s'arrête. Supprimer une app « avec ses fichiers » supprime aussi sa base.

## Terminal et logs

Onglet **Terminal** d'une app : lance une commande dans son dossier, comme dans un terminal sur
ordinateur (`npm run admin -- ajouter vous@exemple.fr`, `npm install paquet`, `npx …`, `node …`). Les
scripts du projet et les dernières commandes sont proposés en raccourcis ; si la commande pose une
question, répondez dans le champ du bas (**Fin** = Ctrl-D). Logs, terminal et journal du démon ont des
boutons **Copier** et **Partager** (messagerie, e-mail, Drive…).

## Git

- **Mettre à jour** : récupère les nouveaux commits (fast-forward), relance `npm install` si
  `package.json` ou le lockfile ont changé, exécute la commande de build, redémarre l'app.
- **Onglet Git** : branche, derniers commits, changement de branche, vérification des nouveautés.
- **Réglages → Vérif. Git (min)** : vérifie toutes les N minutes et met à jour tout seul.
- **Connecter Git** : token GitHub (lien de création fourni) ou token d'un autre serveur
  (GitLab, Gitea, Bitbucket…). Le token reste sur le téléphone ; il n'est jamais écrit dans les
  adresses des dépôts ni renvoyé par l'API.

Seules les adresses HTTPS sont prises en charge (Git est fait en JavaScript, sans SSH).

## Réseau : ouvrir les apps depuis les autres appareils

Icône **Wi-Fi** en haut, ou **Réglages → Réseau local** d'une app. Un partage ouvre un port sur le
Wi-Fi et le relaie vers l'app (même si elle n'écoute que sur `127.0.0.1`) ou vers un autre appareil
(`192.168.1.50:80`…). Chaque partage affiche son adresse (`http://192.168.1.23:13000`),
les connexions en cours et le volume échangé. Seuls les appareils du réseau local sont acceptés,
sauf si vous cochez l'option « hors réseau local ». Le trafic n'est pas chiffré : réservez cela
aux réseaux de confiance. **Piloter DroidNode depuis un autre appareil** expose aussi l'interface
(lien avec token à copier).

## Journal du démon

Menu **⋯ → Journal du démon** : démarrages et plantages des apps, mises à jour Git, partages et
connexions refusées, actions effectuées, erreurs. Filtres Tout / Infos / Alertes / Erreurs et recherche.

## Ce qui fonctionne, ce qui ne fonctionne pas

| ✔ Fonctionne | ✖ Ne fonctionne pas |
|---|---|
| Serveurs Node.js : Express, Fastify, Hono, Koa, Socket.IO, bots Discord/Telegram… | Modules natifs à compiler sur place (node-gyp : `sqlite3`, `bcrypt`, `canvas`…) : utilisez les variantes en JS/WASM (`sql.js`, `bcryptjs`, PGlite…) |
| `npm install`, `npm start`, `npm run build`, TypeScript via `tsx` | Paquets sans binaire pour Android (rare : esbuild, rolldown, lightningcss en ont un) |
| Outils avec binaire précompilé pour Android : esbuild, Vite, rolldown… | Ports < 1024 (interdits par Android sans root) |
| Node.js 24 LTS (`--env-file`, `node --run`…) | Accès Git en SSH |

## Comment ça marche

```
APK
├── libnodeexe.so       Node.js 24 LTS pour Android (paquet Termux nodejs-lts)
├── lib*.so             ses bibliothèques (OpenSSL, ICU, libuv…), renommées par scripts/termux-node.py
├── libnodebin.so       petit lanceur « node » (android/app/src/main/cpp/nodebin.c)
└── assets/nodejs-project.zip
    ├── src/            démon DroidNode : API, supervision, Git (isomorphic-git), relais réseau
    ├── public/         interface web (affichée dans l'app)
    └── node_modules/   isomorphic-git, npm
```

L'app cible Android 9 (targetSdk 28), comme Termux : c'est ce qui autorise l'exécution des binaires
installés par npm dans `node_modules` (esbuild, rolldown…). L'app crée des liens
`node`, `npm`, `npx` et `dnsh` vers `libnodebin.so`, qui choisit son rôle selon le nom utilisé.
`dnsh` (`src/android/sh.js`) permet d'utiliser les commandes de `node_modules/.bin` en les faisant
lancer par node. Un service au premier plan (notification) lance `node src/server.js` et le relance
s'il s'arrête ; l'interface est une WebView sur `http://127.0.0.1:8090`. Si ce port est déjà pris
par un autre programme (ancienne version Termux de DroidNode, autre build…), le démon prend le suivant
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
node src/cli.js help      # toutes les commandes (add, logs, update, share, daemon logs…)
npm test                  # bout en bout : apps, Git (serveur HTTP local avec token), réseau, journal
```

## API HTTP

`Authorization: Bearer <token>` (dans `<DROIDNODE_HOME>/config.json`)

| Méthode | Route | Action |
|---|---|---|
| GET/POST | `/api/apps` | liste / ajouter `{name, repo, branch, script, build, port, env, autostart, autoUpdate, install, start}` |
| GET/PATCH/DELETE | `/api/apps/:nom` | détail / réglages / supprimer (`?files=1`) |
| POST | `/api/apps/:nom/start\|stop\|restart\|install\|update\|check\|checkout` | actions (`checkout` : `{branch}`) |
| GET | `/api/apps/:nom/git`, `/api/apps/:nom/logs?lines=` | infos Git, logs |
| GET/POST | `/api/apps/:nom/exec` | terminal : scripts et historique / lancer `{command}` → `{id}` |
| GET/POST | `/api/apps/:nom/exec/:id?from=`, `…/input`, `…/kill` | sortie (par morceaux), réponse `{data, eof}`, arrêt |
| POST | `/api/update-all`, `/api/shutdown` | |
| GET/POST/DELETE | `/api/git/accounts[/:hôte]` | comptes Git (tokens masqués) |
| GET | `/api/git/repos` | dépôts GitHub du compte connecté |
| POST | `/api/git/probe` | `{url}` → branches, branche par défaut |
| GET/DELETE | `/api/daemon/logs?lines=&level=&q=` | journal du démon |
| GET | `/api/network` | IP du téléphone + partages |
| POST/PATCH/DELETE | `/api/network/shares[/:id]` | partages `{app}` ou `{host, targetPort}`, `port`, `lanOnly`, `enabled` |
