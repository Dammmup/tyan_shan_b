# Tyan Shan Backend

NestJS API для автоматизации ресторана (MongoDB + Socket.io).

## Local

```bash
cp .env.example .env
npm install
npm run seed
npm run start:dev
```

- API: `http://localhost:3000/api/v1`
- Swagger: `http://localhost:3000/docs`, если в `.env` стоит `API_DOCS=1`

## Данные

Сервер сам обновляет старые данные при запуске (`src/modules/migrations`) и
отмечает каждое обновление в коллекции `migrations`, поэтому повтор безопасен.

| Команда | Что делает |
| --- | --- |
| `npm run seed` | демо-данные в пустую базу; непустую не трогает без `WIPE=1` |
| `npm run import:menu` | меню из PDF; `REPLACE=1` заменяет прежнее |
| `npm run sync:roles` | добавляет системным ролям недостающие права; `RESET=1` возвращает исходные |
| `npm run secure:accounts` | показывает учётные записи с демо-паролями; `APPLY=1` заменяет их |

## Проверки

```bash
npm run lint
npm test
npm run test:e2e   # нужен MongoDB, адрес в TEST_MONGODB_URI
```

Как сервер общается с программой печати: [docs/printer-agent.md](docs/printer-agent.md).

## Render

В настройках Web Service:

| Setting | Value |
| --- | --- |
| **Build Command** | `npm install && npm run build` |
| **Start Command** | `npm run start` |

`npm start` = `node dist/main` (уже собранный JS). Не используй `nest start` на Render — на free/small инстансе это даёт OOM.

Обязательные env:

- `MONGODB_URI`
- `JWT_ACCESS_SECRET` — своё случайное значение; со значением из примера сервер не запустится
- `CORS_ORIGIN` — URL фронта на Vercel (без слэша в конце)
- `PORT` — Render подставляет сам

После деплоя: `https://<service>.onrender.com/api/v1`.
