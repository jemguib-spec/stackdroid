# DroidNode

Installer, lancer **en arrière-plan** et **mettre à jour via Git** des serveurs Node.js
directement depuis un téléphone Android (avec [Termux](https://f-droid.org/packages/com.termux/)).

- Zéro dépendance npm, Node.js ≥ 18
- Une **CLI** (`droidnode`) et une **interface web** adaptée au mobile
- Supervision : redémarrage auto en cas de crash, logs par app, démarrage au boot du téléphone
- **Git** : clone, `pull` + `npm install` + build + restart en une commande, changement de branche,
  vérification des nouveaux commits, mise à jour automatique périodique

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

## Connexion Git (dépôts privés)

Dans l'interface web, touchez **Connecter Git** en haut à droite. En ligne de commande :

```sh
droidnode login              # GitHub : ouvre le lien de création de token puis le demande
droidnode repos              # liste vos dépôts (privés compris)
droidnode add api moi/api-privee --start

droidnode ssh-key            # alternative : crée une clé SSH, l'affiche et teste GitHub
droidnode login <token> --host gitlab.com   # GitLab, Gitea, Bitbucket…
droidnode probe moi/projet   # tester l'accès et voir les branches avant de cloner
droidnode accounts           # ce qui est configuré
droidnode logout
```

- **Token HTTPS** : créez-le sur <https://github.com/settings/tokens/new?scopes=repo&description=DroidNode>.
  Il est stocké dans `~/.droidnode/credentials.json` (lisible par vous seul) et transmis à Git
  via `GIT_ASKPASS` : il n'apparaît jamais dans les URLs, dans `.git/config` ni dans l'API.
  Une fois GitHub connecté, l'écran d'ajout propose la liste de vos dépôts.
- **Clé SSH** : générée dans `~/.ssh/id_ed25519`, à ajouter sur <https://github.com/settings/ssh/new>.
  Si une clé existe et qu'aucun token GitHub n'est enregistré, `moi/projet` est cloné en SSH.
- Formats d'adresse acceptés : `moi/projet`, `github.com/moi/projet`, `https://…`, `git@…:…`.
- Quand vous collez une adresse, DroidNode vérifie l'accès et propose les branches
  avant de cloner. Git ne demande jamais de mot de passe en arrière-plan : en cas
  de refus, le message explique quoi faire.

## Réseau : accéder aux apps depuis les autres appareils

Les appareils connectés au même Wi-Fi (PC, tablette, TV…) peuvent joindre le téléphone par son
adresse IP locale. Beaucoup d'apps n'écoutent que sur `127.0.0.1` : DroidNode intègre donc un
**relais** qui ouvre un port sur le Wi-Fi et le redirige vers l'app, sans toucher à son code.

```sh
droidnode net                          # IP du téléphone, partages, connexions en cours
droidnode share mon-api                # → http://192.168.1.23:13000 (port de l'app + 10000)
droidnode share mon-api --port 8080    # port d'écoute au choix (≥ 1024 sur Android)
droidnode share camera --to 192.168.1.50:80 --port 8081   # relais vers un autre appareil
droidnode share --ui                   # piloter DroidNode depuis le PC (port 8091, token exigé)
droidnode unshare mon-api
```

Dans l'interface : icône Wi-Fi en haut, ou **Réglages → Réseau local** sur chaque app.
Chaque partage affiche l'adresse à ouvrir, les connexions en cours (avec l'IP des appareils)
et le volume échangé ; un interrupteur l'active/désactive.

- Par défaut, seules les IP du **réseau local** (192.168.x, 10.x, 172.16–31.x, Tailscale 100.64/10)
  sont acceptées ; `--public` lève cette restriction.
- Le trafic n'est pas chiffré : à réserver aux réseaux de confiance.
- Les partages sont rouverts automatiquement au démarrage du démon.
- Si l'IP n'apparaît pas (Android ≥ 11 la masque parfois), installez `pkg install net-tools`
  ou regardez-la dans *Réglages Android → Wi-Fi → votre réseau*.

## Journal du démon

Tout ce que fait le démon y est consigné : démarrages et plantages des apps, mises à jour Git,
partages réseau et connexions refusées, actions de l'API, tokens refusés, erreurs.

```sh
droidnode daemon logs              # 100 dernières lignes
droidnode daemon logs -f           # suivi en direct
droidnode daemon logs --level warn # alertes et erreurs seulement
```

Dans l'interface : menu **⋯ → Journal du démon** (filtres Tout / Infos / Alertes / Erreurs et recherche).
Fichier : `~/.droidnode/logs/_daemon.log` (rotation à 2 Mo).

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
| POST    | `/api/update-all`, `/api/self-update`, `/api/shutdown` |         |
| GET/POST| `/api/git/accounts`            | comptes Git (tokens masqués) / ajouter `{host, token, username}` |
| DELETE  | `/api/git/accounts/:hôte`      | retirer un compte               |
| GET     | `/api/git/repos`               | dépôts GitHub du compte connecté |
| POST    | `/api/git/probe`               | `{url}` → branches, branche par défaut |
| POST    | `/api/git/ssh-key`, `/api/git/ssh-test` | créer / tester la clé SSH |
| GET     | `/api/daemon/logs?lines=&level=&q=` | journal du démon (DELETE pour vider) |
| GET     | `/api/network`                 | IP du téléphone + partages      |
| POST    | `/api/network/shares`          | `{app}` ou `{host, targetPort}`, `port`, `lanOnly` |
| PATCH/DELETE | `/api/network/shares/:id` | `{enabled, port, lanOnly}` / supprimer |

## Développement

```sh
npm test    # bout en bout (ajout, update, checkout, crash) + authentification Git par token + relais réseau et journal
```
