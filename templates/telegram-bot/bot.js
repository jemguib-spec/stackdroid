// Bot Telegram sans dépendance (API HTTP de Telegram, « long polling » : aucun port à ouvrir).
// 1. Sur Telegram, écrivez à @BotFather : /newbot, puis copiez le token.
// 2. Dans StackDroid : Réglages de l'app → Secrets → TELEGRAM_TOKEN=<token>, puis redémarrez.
const token = process.env.TELEGRAM_TOKEN;
if (!token) {
  console.error('TELEGRAM_TOKEN manquant : ajoutez-le dans Réglages → Secrets, puis redémarrez l’app.');
  process.exit(1);
}
const api = async (method, body) => {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`${method} : ${j.description}`);
  return j.result;
};

function reply(text) {
  const t = (text || '').trim();
  if (t === '/start') return 'Bonjour ! Je tourne sur un téléphone Android avec StackDroid. Envoyez-moi un message.';
  if (t === '/heure') return `Il est ${new Date().toLocaleTimeString('fr-FR')}.`;
  return `Vous avez dit : « ${t} »`;
}

(async () => {
  const me = await api('getMe');
  console.log(`Bot @${me.username} en ligne`);
  let offset = 0;
  for (;;) {
    try {
      const updates = await api('getUpdates', { offset, timeout: 50 });
      for (const u of updates) {
        offset = u.update_id + 1;
        if (u.message && u.message.text) await api('sendMessage', { chat_id: u.message.chat.id, text: reply(u.message.text) });
      }
    } catch (e) {
      console.error(e.message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
