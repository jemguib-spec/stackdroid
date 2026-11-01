# DroidNode

Installer, lancer **en arrière-plan** et **mettre à jour via Git** des serveurs Node.js
directement depuis un téléphone Android (avec [Termux](https://f-droid.org/packages/com.termux/)).

- Zéro dépendance npm, Node.js ≥ 18
- Une **CLI** (`droidnode`) et une **interface web** moderne, animée, pensée pour
  **téléphone** (barre d'onglets en bas) **et tablette** (rail latéral, grilles, panneaux)
- Supervision : redémarrage auto en cas de crash, logs par app, démarrage au boot du téléphone
- **Git** : clone, `pull` + `npm install` + build + restart en une commande, changement de branche,
  vérification des nouveaux commits, mise à jour automatique périodique

## App Android autonome (sans Termux)

Une vraie app Android : **Node.js 18, npm et Git sont intégrés**, rien d'autre à installer.

1. Téléchargez l'APK depuis l'onglet **Actions** du dépôt (workflow « Android », artefact
   `droidnode-apk`) ou depuis une **Release** : prenez `droidnode-v…-arm64-v8a.apk`
   (presque tous les téléphones récents) ou `…-universal.apk` en cas de doute.
2. Ouvrez-le sur le téléphone et autorisez l'installation depuis cette source.
3. Lancez **DroidNode** : l'interface s'ouvre, ajoutez une app depuis une URL Git ou vos dépôts GitHub.

- Vos serveurs tournent en arrière-plan grâce à une notification permanente
  (« Arrêter » pour tout couper). Dans **Réglages → Démarrage**, désactivez l'optimisation de
  batterie et activez le lancement au démarrage du téléphone.
- Git intégré : URL `https://` uniquement (pas de SSH) ; pour un dépôt privé, ajoutez un token
  dans **Git → Identifiants HTTPS**.
- Les modules npm natifs (qui doivent être compilés en C/C++) ne peuvent pas être installés.
- L'app cible Android 9 (API 28), comme Termux, pour pouvoir exécuter `node`, `npm` et les
  scripts de vos projets : Android peut afficher un avertissement à l'installation.

Construire l'APK soi-même : `npm run android` (NDK Android, Java 17 et Gradle requis) — c'est ce
que fait le workflow `.github/workflows/android.yml`, qui teste aussi l'APK dans un émulateur.

## Installation (Termux)

1. Installez **Termux** depuis F-Droid (la version du Play Store est obsolète).
   Pour le démarrage au boot, installez aussi **Termux:Boot**.
2. Dans Termux :

```sh
pkg install -y git
git clone https://github.com/jemguib-spec/npm.git ~/droidnode
sh ~/droidnode/install.sh
```

Le script installe `nodejs`, `git`, `openssh`, crée la commande `droidnode` et démarre le démon.

> Dans les réglages Android, **désactivez l'optimisation de batterie pour Termux**,
> sinon Android peut tuer vos serveurs en arrière-plan. DroidNode active
> automatiquement `termux-wake-lock` quand le démon démarre.

## Utilisation rapide

```sh
# Cloner un dépôt, installer les dépendances et démarrer sur le port 3000
droidnode add mon-api https://github.com/moi/mon-api.git --port 3000 --start

# Raccourci GitHub
droidnode add blog moi/blog --branch prod --build "npm run build" --autostart --start

# Un dossier déjà présent sur le téléphone
droidnode add test ~/projets/test --script "node server.js" --start

droidnode ls                 # état des apps
droidnode logs mon-api -f    # suivre les logs
droidnode restart mon-api
droidnode ui                 # ouvre l'interface web dans le navigateur
```

Vous pouvez ensuite fermer Termux : les serveurs continuent de tourner.

## Git

```sh
droidnode git mon-api                 # branche, commit, modifs locales, derniers commits
droidnode check mon-api               # y a-t-il des nouveaux commits sur le dépôt ?
droidnode update mon-api              # git pull --ff-only → npm install (si package*.json a changé)
                                      #   → commande de build → redémarrage si l'app tournait
droidnode update --all                # toutes les apps
droidnode checkout mon-api dev        # changer de branche (puis réinstalle et redémarre)
droidnode set mon-api autoUpdate=10   # vérifie toutes les 10 min et met à jour tout seul
droidnode self-update                 # met à jour DroidNode lui-même (git pull)
```

Tout cela est aussi disponible dans l'interface web (bouton **⎇ Git** sur chaque app).

**Dépôts privés** : utilisez SSH (`ssh-keygen -t ed25519`, ajoutez `~/.ssh/id_ed25519.pub`
dans GitHub → *Settings → SSH keys*, puis `git@github.com:moi/projet.git`),
ou une URL HTTPS avec un *personal access token*. Git ne demande jamais de mot de passe
de manière interactive (le démon tourne en arrière-plan) : l'authentification doit être
configurée à l'avance.

## Réglages d'une app

```sh
droidnode set mon-api script="node dist/index.js" port=8080 autostart=true
droidnode set mon-api env.NODE_ENV=production env.API_KEY=xxx
droidnode set mon-api env.API_KEY=          # supprime la variable
droidnode set mon-api autorestart=false
```

| Clé           | Rôle                                                              |
|---------------|-------------------------------------------------------------------|
| `script`      | Commande de lancement (détectée auto : `npm start`, `node index.js`…) |
| `build`       | Commande lancée après installation / mise à jour                  |
| `port`        | Passé à l'app via la variable `PORT`                              |
| `env.CLE`     | Variables d'environnement                                         |
| `autostart`   | Démarre l'app quand le démon démarre (et donc au boot)            |
| `autorestart` | Redémarre en cas de crash (délai progressif 1s → 30s). Actif par défaut |
| `autoUpdate`  | Minutes entre deux vérifications Git (0 = désactivé)              |

Redémarrez l'app pour appliquer les changements.

## Démarrage au boot du téléphone

```sh
droidnode boot on    # crée ~/.termux/boot/droidnode
```

Ouvrez une fois l'app **Termux:Boot**. Au démarrage du téléphone, le démon se lance et
démarre toutes les apps marquées `autostart`.

## Interface web

`droidnode ui` ouvre le panneau. Astuce : « Ajouter à l'écran d'accueil » dans le navigateur
pour l'utiliser comme une app. Cinq onglets :

| Onglet       | Contenu |
|--------------|---------|
| **Apps**     | état en direct, démarrer / arrêter / relancer, logs, **scripts npm** (`npm run …`, `npm install`), Git, réglages, ajout d'une app (URL Git, dépôts GitHub, dossier local) |
| **Git**      | dépôts installés (vérifier / tout mettre à jour), **explorateur GitHub** pour installer un dépôt en un geste, identité Git, tokens HTTPS (dépôts privés), clé SSH |
| **Réseau**   | interfaces (Wi-Fi, données mobiles, VPN, USB…) et adresses IP, infos Wi-Fi / scan / activer-couper (avec Termux:API), **adresse d'écoute du panneau** (téléphone seul, tout le réseau ou une interface), ports en écoute, test DNS + TCP |
| **Système**  | jauges CPU, mémoire, stockage, batterie ; versions Node / npm / Git ; journal du démon |
| **Réglages** | thème clair / sombre / auto, couleur d'accent, animations, fréquence d'actualisation, démarrage au boot, token, redémarrage du démon, mises à jour |

Les infos Wi-Fi et batterie utilisent `pkg install termux-api` + l'app **Termux:API** (F-Droid).

## Interface web et sécurité

Le démon écoute sur `127.0.0.1:8090`. Toutes les routes `/api` exigent un token généré au
premier lancement (dans `~/.droidnode/config.json`). `droidnode ui` ouvre l'interface avec
le token déjà renseigné.

Pour piloter depuis un PC sur le même Wi-Fi, mettez `"host": "0.0.0.0"` dans
`config.json` puis `droidnode daemon restart`, et ouvrez `http://IP-du-téléphone:8090/#token=…`.
Attention : l'API permet d'exécuter des commandes, ne l'exposez que sur un réseau de confiance.

## Fichiers

```
~/.droidnode/
  config.json    host, port, token
  apps.json      apps enregistrées
  apps/<nom>/    dépôts clonés
  logs/<nom>.log logs de chaque app (rotation à 5 Mo) ; _daemon.log pour le démon
```

## API HTTP

`Authorization: Bearer <token>`

| Méthode | Route                          | Action                          |
|---------|--------------------------------|---------------------------------|
| GET     | `/api/apps`                    | liste                           |
| POST    | `/api/apps`                    | ajouter `{name, repo\|dir, branch, script, build, port, env, autostart, autoUpdate, install, start}` |
| PATCH   | `/api/apps/:nom`               | modifier les réglages           |
| DELETE  | `/api/apps/:nom?files=1`       | supprimer                       |
| POST    | `/api/apps/:nom/start\|stop\|restart\|install` |                 |
| POST    | `/api/apps/:nom/update`        | git pull + install + build + restart |
| POST    | `/api/apps/:nom/check`         | `git fetch`, renvoie `{ahead, behind}` |
| POST    | `/api/apps/:nom/checkout`      | `{branch}`                      |
| GET     | `/api/apps/:nom/git`           | infos Git                       |
| GET     | `/api/apps/:nom/logs?lines=200`| logs                            |
| GET     | `/api/apps/:nom/scripts`       | scripts npm du package.json     |
| POST    | `/api/apps/:nom/run`           | `{script}` → `npm run <script>` |
| GET/PATCH | `/api/config`                | adresse / port d'écoute, URL du panneau |
| POST    | `/api/config/token`            | génère un nouveau token         |
| POST    | `/api/daemon/restart`, `/api/boot` | redémarrer le démon ; `{enabled}` démarrage au boot |
| GET     | `/api/system`, `/api/network`, `/api/daemon/logs` | infos système / réseau / journal |
| POST    | `/api/network/probe`, `/api/network/wifi` | `{host, port}` test ; `{enabled}` Wi-Fi |
| GET     | `/api/network/wifi/scan`       | réseaux Wi-Fi visibles          |
| GET     | `/api/git`                     | identité, tokens (masqués), clé SSH |
| PATCH   | `/api/git/identity`            | `{name, email}`                 |
| POST/DELETE | `/api/git/credentials[/:hôte]` | `{host, username, token}`   |
| POST    | `/api/git/ssh`                 | génère une clé ed25519          |
| GET     | `/api/github/repos?user=`      | dépôts GitHub (token ou utilisateur public) |
| POST    | `/api/update-all`, `/api/self-update`, `/api/shutdown` |         |

## Développement

```sh
npm test    # test de bout en bout : dépôt Git local, ajout, update, checkout, crash, arrêt
```
