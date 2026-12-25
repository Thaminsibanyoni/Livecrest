import { cfg } from './config.js';
import { server } from './app.js';
import { stopAll } from './audio.js';
import { close } from './db.js';
server.listen(cfg.port, () => console.log(cfg.name + ' is open on ' + cfg.origin));
process.on('SIGTERM', () => { stopAll(); server.close(() => close().then(() => process.exit(0))); setTimeout(() => process.exit(0), 8000).unref(); });
