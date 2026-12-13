'use strict';
// Catalogue d'apps en un geste : des services connus (surveillance, automatisations, mots de passe, Git,
// domotique…) déjà réglés pour le téléphone : image arm64, port ≥ 1024 (Android refuse les autres sans
// root), dossiers de données gardés, mots de passe générés. Installer = créer un conteneur (ou une stack
// pour les services en plusieurs morceaux) comme si on l'avait réglé soi-même.
const crypto = require('crypto');
const path = require('path');

// images construites sur le téléphone à partir d'un Dockerfile livré avec StackDroid (templates/catalog/<id>)
const BUILDS = path.join(__dirname, '..', 'templates', 'catalog');

const pw = () => crypto.randomBytes(18).toString('base64url');
// mot de passe court et lisible, gardé en variable visible (VNC n'utilise que 8 caractères)
const shortPw = () => Array.from(crypto.randomBytes(8), (b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');

/**
 * Chaque entrée : { id, title, category, description, image, port, env, volumes, secrets (générés),
 * healthPath, notes } ou { compose } pour une stack de plusieurs services. build (au lieu de image) :
 * image construite sur le téléphone depuis templates/catalog/<build>/Dockerfile (logiciel sans image
 * Docker officielle, téléchargé chez son éditeur à chaque construction).
 * env peut contenir ${secret:NOM} : remplacé par le secret généré du même nom (jamais réaffiché), ou
 * ${password} : mot de passe court généré, laissé en variable visible (à lire dans les Réglages de l'app).
 */
const CATALOG = [
  {
    id: 'uptime-kuma', title: 'Uptime Kuma', category: 'Surveillance', image: 'louislam/uptime-kuma:1',
    description: 'Surveille vos sites et services, page d’état et alertes.', port: 3001, volumes: ['/app/data'],
  },
  {
    id: 'n8n', title: 'n8n', category: 'Automatisations', image: 'n8nio/n8n',
    description: 'Automatisations visuelles (comme Zapier), plus de 400 intégrations.', port: 5678, volumes: ['/home/node/.n8n'],
    env: { N8N_SECURE_COOKIE: 'false', GENERIC_TIMEZONE: 'Europe/Paris', N8N_DIAGNOSTICS_ENABLED: 'false' },
  },
  {
    id: 'vaultwarden', title: 'Vaultwarden', category: 'Sécurité', image: 'vaultwarden/server',
    description: 'Gestionnaire de mots de passe compatible Bitwarden.', port: 8000, volumes: ['/data'],
    env: { ROCKET_PORT: '8000', ADMIN_TOKEN: '${secret:ADMIN_TOKEN}', SIGNUPS_ALLOWED: 'true' }, secrets: ['ADMIN_TOKEN'],
    notes: 'Les applications Bitwarden exigent https : ouvrez l’accès Internet (adresse https) pour les connecter. Page d’administration : /admin (jeton dans Réglages → Secrets).',
  },
  {
    id: 'gitea', title: 'Gitea', category: 'Développement', image: 'gitea/gitea:latest-rootless',
    description: 'Votre propre GitHub : dépôts Git, tickets, revues de code.', port: 3000, volumes: ['/var/lib/gitea', '/etc/gitea'],
    env: { GITEA__server__HTTP_PORT: '3000', GITEA__server__SSH_PORT: '2222', GITEA__server__START_SSH_SERVER: 'false', GITEA__database__DB_TYPE: 'sqlite3' },
  },
  {
    id: 'home-assistant', title: 'Home Assistant', category: 'Domotique', image: 'ghcr.io/home-assistant/home-assistant:stable',
    description: 'Domotique : lumières, capteurs, automatisations de la maison.', port: 8123, volumes: ['/config'],
    env: { TZ: 'Europe/Paris' },
    notes: 'Image volumineuse (≈ 600 Mo) : installation longue la première fois. Les appareils Bluetooth/USB du téléphone ne sont pas accessibles.',
  },
  {
    id: 'filebrowser', title: 'File Browser', category: 'Fichiers', image: 'filebrowser/filebrowser',
    description: 'Vos fichiers dans le navigateur : envoi, partage, aperçu.', port: 8081, volumes: ['/srv', '/database'],
    cmd: '--port 8081 --address 0.0.0.0 --database /database/filebrowser.db --root /srv',
    notes: 'Identifiants au premier démarrage : admin, mot de passe affiché dans les logs.',
  },
  {
    id: 'adminer', title: 'Adminer', category: 'Bases de données', image: 'adminer',
    description: 'Gérer MySQL, PostgreSQL, SQLite… depuis le navigateur.', port: 8080,
  },
  {
    id: 'redis', title: 'Redis', category: 'Bases de données', image: 'redis:alpine',
    description: 'Base clé-valeur en mémoire (cache, files d’attente).', port: 6379, volumes: ['/data'],
  },
  {
    id: 'mariadb', title: 'MariaDB', category: 'Bases de données', image: 'mariadb',
    description: 'Base de données compatible MySQL.', port: 3306, volumes: ['/var/lib/mysql'],
    env: { MARIADB_ROOT_PASSWORD: '${secret:MARIADB_ROOT_PASSWORD}', MARIADB_DATABASE: 'app', MARIADB_USER: 'app', MARIADB_PASSWORD: '${secret:MARIADB_PASSWORD}' },
    secrets: ['MARIADB_ROOT_PASSWORD', 'MARIADB_PASSWORD'],
  },
  {
    id: 'mosquitto', title: 'Mosquitto', category: 'Domotique', image: 'eclipse-mosquitto',
    description: 'Serveur MQTT pour objets connectés.', port: 1883, volumes: ['/mosquitto/data'],
    cmd: 'mosquitto -c /mosquitto-no-auth.conf',
    notes: 'Accès anonyme : à n’ouvrir que sur votre Wi-Fi.',
  },
  {
    id: 'nginx', title: 'Nginx', category: 'Web', image: 'nginx:alpine',
    description: 'Serveur web / proxy. Le port 80 est décalé en 2080 sur Android.', port: 80, volumes: ['/usr/share/nginx/html'],
  },
  {
    id: 'antigravity', title: 'Google Antigravity', category: 'Développement', build: 'antigravity', port: 6080,
    description: 'L’application Antigravity de Google (agents de code IA), avec son interface graphique, affichée dans l’app (bureau) ou le navigateur.',
    env: { VNC_PASSWORD: '${password}', RESOLUTION: '1280x800', SCALE: '2' },
    notes: 'Construit sur le téléphone avec l’archive officielle de Google pour Linux arm64 (≈ 1,2 Go une fois installé, première installation longue). '
      + 'Touchez ensuite « Bureau » dans la fiche de l’app : Antigravity s’affiche dans StackDroid, net et à la taille de l’écran (clavier et souris Bluetooth acceptés). « Navigateur » l’ouvre aussi par noVNC (port 6080, mot de passe : variable VNC_PASSWORD de l’onglet Réglages). Puis « Continue with Google » (si la page de connexion plante dans Firefox, touchez le lien affiché dans les logs de l’app : il s’ouvre dans le navigateur du téléphone). '
      + 'Vos projets vont dans /workspace, la connexion et les réglages dans /root (gardés). « Recréer » installe la dernière version. '
      + 'Téléphones 64 bits seulement. Le bureau prend tout seul la taille de l’écran ; la variable SCALE règle la taille du texte (2 : téléphone ou tablette, 1 : écran d’ordinateur).',
  },
  {
    id: 'wordpress', title: 'WordPress', category: 'Web', description: 'Site ou blog WordPress avec sa base MariaDB (stack de 2 services).',
    compose: `services:
  db:
    image: mariadb
    environment:
      MARIADB_ROOT_PASSWORD: \${DB_ROOT_PASSWORD}
      MARIADB_DATABASE: wordpress
      MARIADB_USER: wordpress
      MARIADB_PASSWORD: \${DB_PASSWORD}
    volumes:
      - db:/var/lib/mysql
  wordpress:
    image: wordpress:php8.3-apache
    depends_on: [db]
    ports: ["8085:80"]
    environment:
      WORDPRESS_DB_HOST: 127.0.0.1:3306
      WORDPRESS_DB_USER: wordpress
      WORDPRESS_DB_PASSWORD: \${DB_PASSWORD}
      WORDPRESS_DB_NAME: wordpress
    volumes:
      - wp:/var/www/html
volumes:
  db:
  wp:
`, variables: ['DB_ROOT_PASSWORD', 'DB_PASSWORD'],
    notes: 'Apache écoute sur le port 80, décalé en 2080 sur Android.',
  },
];

function list() {
  return CATALOG.map(({ compose, build, ...x }) => ({ ...x, ...(build ? { built: true } : {}), kind: compose ? 'stack' : 'container', services: compose ? (compose.match(/^ {2}\w[\w-]*:$/gm) || []).length : 1 }));
}
function get(id) {
  const c = CATALOG.find((x) => x.id === id);
  if (!c) throw Object.assign(new Error(`Entrée du catalogue inconnue : ${id}`), { status: 404 });
  return c;
}

/** Options de création (POST /api/apps ou /api/stacks) pour une entrée, mots de passe générés. */
function plan(id, { name } = {}) {
  const c = get(id);
  const generated = {};
  for (const k of c.secrets || []) generated[k] = pw();
  for (const k of c.variables || []) generated[k] = pw();
  if (c.compose) return { kind: 'stack', name: name || c.id, compose: c.compose, variables: generated };
  const env = {};
  for (const [k, v] of Object.entries(c.env || {})) {
    const m = String(v).match(/^\$\{secret:(\w+)\}$/);
    if (!m) env[k] = v === '${password}' ? shortPw() : v;
  }
  const secrets = {};
  for (const [k, v] of Object.entries(c.env || {})) {
    const m = String(v).match(/^\$\{secret:(\w+)\}$/);
    if (m) secrets[k] = generated[m[1]];
  }
  return {
    kind: 'container', name: name || c.id,
    ...(c.build ? { containerBuild: { dir: path.join(BUILDS, c.build), dockerfile: 'Dockerfile' } } : { image: c.image }),
    ...(c.port ? { port: c.port } : {}), env, secrets, volumes: c.volumes || [],
    ...(c.cmd ? { cmd: c.cmd } : {}), ...(c.healthPath ? { healthPath: c.healthPath } : {}), autostart: true, start: true, catalog: c.id,
  };
}

module.exports = { CATALOG, BUILDS, list, get, plan };
