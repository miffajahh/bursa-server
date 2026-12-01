// Jalankan:  node tools/update-emiten.js     (memperbarui data/emiten-data.json dari data riil)
const path = require('path');
require(path.join(__dirname, '..', 'emiten-sync.js')).syncEmiten({ dataDir: process.env.DATA_DIR || path.join(__dirname, '..', 'data') })
  .then(() => process.exit(0))
  .catch(err => { console.error('GAGAL:', err.message); process.exit(1); });