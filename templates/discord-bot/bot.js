// Bot Discord (discord.js).
// 1. https://discord.com/developers/applications → New Application → Bot → Reset Token, copiez le token ;
//    activez « Message Content Intent », puis invitez le bot (OAuth2 → URL Generator → bot).
// 2. Dans StackDroid : Réglages de l'app → Secrets → DISCORD_TOKEN=<token>, puis redémarrez.
const { Client, GatewayIntentBits } = require('discord.js');

if (!process.env.DISCORD_TOKEN) {
  console.error('DISCORD_TOKEN manquant : ajoutez-le dans Réglages → Secrets, puis redémarrez l’app.');
  process.exit(1);
}
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });

client.once('ready', () => console.log(`Bot ${client.user.tag} en ligne`));
client.on('messageCreate', (msg) => {
  if (msg.author.bot) return;
  if (msg.content === '!ping') msg.reply(`Pong ! (${client.ws.ping} ms)`);
  if (msg.content === '!heure') msg.reply(`Il est ${new Date().toLocaleTimeString('fr-FR')}.`);
});
client.login(process.env.DISCORD_TOKEN);
