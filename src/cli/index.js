import { readFileSync } from 'node:fs';
import { validateConfig, privateHome, saveApiToken } from '../lib/config.js';
import { control } from '../lib/control.js';
import { getSettings } from '../server/settings.js';
const json = value => JSON.stringify(value, null, 2);
const home = ctx => privateHome(ctx.api.config.path);
export default {
  'weixin-bridge:status': { description: 'Show connection, counters and blocked jobs (no credentials).', async run(ctx) { return json(await getSettings({ config: ctx.api.config })); } },
  'weixin-bridge:login': { description: 'Create a QR login; prints a private QR image path. Start the plugin service first.', async run(ctx) { const result = await control(home(ctx), 'login', {}); delete result.qrImage; return json(result); } },
  'weixin-bridge:verify': { description: 'Submit the digits displayed on your phone during QR pairing.', async run(ctx) { return json(await control(home(ctx), 'verify', { code: ctx.args[0] })); } },
  'weixin-bridge:logout': { description: 'Forget the WeChat credentials, session mappings and inbox; log in again to reconnect.', async run(ctx) { return json(await control(home(ctx), 'logout', {})); } },
  'weixin-bridge:discard': { description: 'Discard a blocked message after review and release the sender queue.', async run(ctx) { return json(await control(home(ctx), 'discard', { id: ctx.args[0] })); } },
  'weixin-bridge:configure': {
    description: 'Set --api-url URL --bot-id ID --allow-from id1,id2 [--token-file PATH].',
    async run(ctx) {
      const current = validateConfig(ctx.api.config.get()); let tokenFile;
      for (let i = 0; i < ctx.args.length; i += 2) {
        const flag = ctx.args[i], value = ctx.args[i + 1];
        if (value === undefined) throw new Error('missing_option_value');
        if (flag === '--api-url') current.apiUrl = value;
        else if (flag === '--bot-id') current.botId = value;
        else if (flag === '--allow-from') current.allowFrom = value ? value.split(',') : [];
        else if (flag === '--token-file') tokenFile = value;
        else throw new Error('unknown_option');
      }
      const config = validateConfig(current);
      if (tokenFile) saveApiToken(home(ctx), config.apiUrl, readFileSync(tokenFile, 'utf8').trim());
      ctx.api.config.replace(config);
      return json(await getSettings({ config: ctx.api.config }));
    },
  },
};
