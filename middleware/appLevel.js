// Turns away app builds too old for this server, with a message in words.
//
// The app sends its "app level" in X-App-Level: a small number, raised in the
// app (lib/core/app_level.dart) whenever a server change needs a newer app.
// Builds from before this check send nothing and count as level 0. Nothing is
// turned away until MIN_APP_LEVEL is set (on Render): set it once the phones
// have the new APK, and an older one then says "install the new app" instead
// of failing on save with a message about a field it never showed.

const UPDATE_MESSAGE =
  'ആപ്പിന്റെ പുതിയ പതിപ്പ് ഇൻസ്റ്റാൾ ചെയ്യുക. ഈ പതിപ്പ് ഇനി പ്രവർത്തിക്കില്ല.';

function minimumLevel() {
  const level = parseInt(process.env.MIN_APP_LEVEL, 10);
  return Number.isFinite(level) && level > 0 ? level : 0;
}

function appLevelOf(req) {
  const level = parseInt(req.get('X-App-Level'), 10);
  return Number.isFinite(level) && level > 0 ? level : 0;
}

function requireAppLevel(req, res, next) {
  const minimum = minimumLevel();
  if (minimum === 0 || appLevelOf(req) >= minimum) return next();
  // 426 Upgrade Required. Old builds show the message as an error; newer
  // ones know the code and show a full-screen "update" page.
  return res.status(426).json({
    message: UPDATE_MESSAGE,
    code: 'APP_UPDATE_REQUIRED',
    minLevel: minimum
  });
}

module.exports = { requireAppLevel, UPDATE_MESSAGE };
