const path = require('node:path');
const { createApp } = require('./app');

const PORT = Number(process.env.PORT || 3001);
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data.sqlite');

const { server } = createApp({ dbPath: DB_PATH });

server.listen(PORT, () => {
  console.log(`URL Shortener + Analytics running at http://localhost:${PORT}`);
});
