// Тонкая обвязка запуска: читает env, создаёт реальных клиентов (SDK Anthropic,
// firebase-admin) и поднимает сервер. Вся логика живёт в app.js — её тестируем
// через createApp({...}) с фейковыми клиентами. При отсутствии ключей процесс
// не падает: запросы получают понятный ответ о ненастроенном сервисе.

const { createApp } = require('./app');
const Anthropic = require('@anthropic-ai/sdk');
const admin = require('firebase-admin');

function createNotConfiguredError(message) {
  const error = new Error(message);
  error.code = 'FIREBASE_NOT_CONFIGURED';
  return error;
}

// Ключ — только из env; ни один ключ не попадает в репозиторий.
const anthropic = process.env.ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  : null;
if (!anthropic) {
  console.error('ANTHROPIC_API_KEY не задан: чат будет отвечать ошибкой настройки, процесс не падает.');
}

let verifyUser;
let getUserDoc;

const missingFirebaseVars = ['FIREBASE_PROJECT_ID', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY']
  .filter((name) => !process.env[name]);

if (missingFirebaseVars.length > 0) {
  const message = `Не заданы переменные окружения: ${missingFirebaseVars.join(', ')}`;
  console.error('Firebase Admin не настроен:', message);
  const notConfigured = createNotConfiguredError(message);
  verifyUser = async () => { throw notConfigured; };
  getUserDoc = async () => { throw notConfigured; };
} else {
  try {
    admin.initializeApp({
      credential: admin.credential.cert({
        projectId: process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        // Приватный ключ приходит из Render с экранированными переносами строк.
        privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
      }),
    });
    verifyUser = (idToken) => admin.auth().verifyIdToken(idToken);
    getUserDoc = async (uid) => {
      const snap = await admin.firestore().collection('users').doc(uid).get();
      return snap.exists ? snap.data() : null;
    };
  } catch (e) {
    console.error('Firebase Admin не инициализировался:', (e && e.message) || e);
    const notConfigured = createNotConfiguredError('Firebase Admin не инициализировался');
    verifyUser = async () => { throw notConfigured; };
    getUserDoc = async () => { throw notConfigured; };
  }
}

const app = createApp({ anthropic, verifyUser, getUserDoc });
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server on ${PORT}`));
