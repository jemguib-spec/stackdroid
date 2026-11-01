'use strict';
// Appelé par git via GIT_ASKPASS avec une invite du type :
//   "Username for 'https://github.com': "
//   "Password for 'https://user@github.com': "
// Répond avec le compte enregistré pour cet hôte, sinon une chaîne vide (git échoue proprement).
const { getAccount } = require('./credentials');

const prompt = process.argv[2] || '';
const m = prompt.match(/'(?:https?:\/\/)?(?:[^@'/]+@)?([^'/]+)/);
const acc = m ? getAccount(m[1]) : null;

if (!acc) process.stdout.write('\n');
else if (/^username/i.test(prompt)) process.stdout.write(`${acc.username}\n`);
else if (/^password/i.test(prompt)) process.stdout.write(`${acc.token}\n`);
else process.stdout.write('\n');
