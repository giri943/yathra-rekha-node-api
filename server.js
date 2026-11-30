require('dotenv').config();
// Before anything opens a connection: see utils/network.js.
require('./utils/network').configureOutboundNetwork();
const mongoose = require('mongoose');
const { createApp } = require('./app');

const app = createApp();
const PORT = process.env.PORT || 3000;

// MongoDB connection
mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/yathra-rekha', {})
.then(() => console.log('Connected to MongoDB'))
.catch(err => console.error('MongoDB connection error:', err));

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT} (Node ${process.version})`);
  // Telegram must know where to deliver messages and button presses.
  require('./services/telegram/bot').registerWebhook();
});
