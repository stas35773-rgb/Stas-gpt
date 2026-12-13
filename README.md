# StasGPT

Мобильный чат с ИИ (React Native / Expo) и сервер на Node.js / Express. Диалоговый ИИ — модели Claude через официальный Anthropic API; ассистент представляется как **StasGPT** и не скрывает, что он ИИ. Генерация картинок — Pollinations, вход и тарифы — Firebase.

## Структура

| Путь | Что это |
| --- | --- |
| `App.js`, `firebase.js` | Клиент Expo (чат, модели меню, вложения) |
| `server/app.js` | Маршруты, проверки (авторизация, блокировка, тариф), нормализация истории, сборка запроса к Claude |
| `server/index.js` | Запуск: читает env, создаёт клиентов Anthropic SDK и Firebase Admin |
| `server/models.js` | Маппинг modelString → конфигурация Claude + гейт тарифов |
| `server/history.js` | Нормализация истории чата перед отправкой в модель |

## Сервер локально

```bash
cd server
npm install
npm test        # node:test, без сети
npm start       # нужен ANTHROPIC_API_KEY, иначе чат ответит ошибкой настройки
```

Без `ANTHROPIC_API_KEY` сервер стартует и остаётся живым — на запросы отвечает понятным текстом («Сервис временно не настроен…»).

## Переменные окружения (Render)

| Переменная | Назначение |
| --- | --- |
| `ANTHROPIC_API_KEY` | Платный ключ Anthropic — единственный источник ключа для SDK |
| `FIREBASE_PROJECT_ID` | projectId сервисного аккаунта Firebase |
| `FIREBASE_CLIENT_EMAIL` | email сервисного аккаунта |
| `FIREBASE_PRIVATE_KEY` | приватный ключ сервисного аккаунта (переносы строк экранируются как `\n`) |
| `PORT` | порт слушателя (Render задаёт сам) |

Ключи задаются только в дашборде Render и не хранятся в репозитории.

## Деплой на Render

1. Web Service из этого репозитория: Root Directory `server`, Build `npm install`, Start `npm start`. Node-версия зафиксирована полем `engines` в `server/package.json` (20.x).
2. Задать переменные из таблицы выше в Environment.

## Firebase service account

Сервер проверяет Firebase ID-токен клиента и читает `users/{uid}` (блокировка, тариф) через Admin SDK — ему нужен сервисный аккаунт:

1. Firebase Console → Project Settings → **Service accounts**.
2. **Generate new private key** → скачается JSON.
3. Из JSON взять `project_id`, `client_email`, `private_key` и внести тремя переменными в Render (`FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`).

JSON-файл и приватный ключ в git не попадают. Владельцу также стоит проверить правила Firestore: клиент не должен уметь писать себе `plan`/`blocked`.

## Модели

Строки моделей в приложении — внутренние ключи меню; реальная модель Claude выбирается на сервере (`server/models.js`): flash → Claude Haiku, pro/smart → Claude Sonnet, expert/build → Claude Opus. Неизвестный или старый id тихо уходит на самую дешёвую конфигурацию. Доступ по тарифу проверяется сервером: free — flash, plus — flash/pro/smart, pro — все.
