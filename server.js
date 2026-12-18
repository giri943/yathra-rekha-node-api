require('dotenv').config();
// Before anything opens a connection: see utils/network.js.
require('./utils/network').configureOutboundNetwork();
const mongoose = require('mongoose');
const { createApp } = require('./app');

const app = createApp();
const PORT = process.env.PORT || 3000;

// MongoDB connection. Connections are opened at start and kept: the home
// screen asks about 20 things at once (dashboard and trips), and without
// them each one first waits for a brand-new connection to Atlas (network,
// TLS, sign-in), which made the first screens after a start slow.
mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/yathra-rekha', {
  minPoolSize: 20,
})
.then(() => {
  console.log('Connected to MongoDB');
  require('./middleware/auth').warmUp();
})
.catch(err => console.error('MongoDB connection error:', err));

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT} (Node ${process.version})`);
  // Telegram must know where to deliver messages and button presses.
  require('./services/telegram/bot').registerWebhook();
});
